/**
 * Incremental materialization's SQL rules. PostHog's tests, at 938cae8f0d,
 * ported case by case, under their own names: products/data_modeling/backend/
 * test/test_incremental_eligibility.py (`TestIncrementalEligibility`,
 * `TestStarExpansion`), test_incremental_filter.py
 * (`TestInjectIncrementalFilter`) and test_incremental_config.py's fingerprint
 * cases. Each query in DataFusion's SQL rather than HogQL:
 * `toStartOfDay(timestamp)` is `date_trunc('day', timestamp)`, `count()` is
 * `count(*)`, `quantileExact(0.5)(1)` is `median(1)`, `any(x)` is `min(x)`.
 * PostHog's `Database()` is Plovent's virtual tables, `tables: {}`.
 *
 * Not ported: `test_nullable_unique_key_is_blocked`, which reads the stored
 * ClickHouse types for `Nullable(…)`; Basin SQL's description of a view's
 * columns says nothing of nulls, and a null key fails its run instead.
 *
 * Then Plovent's own: pipe syntax, the window, DataFusion's constructs, the
 * literals, event time, and every rewrite run in both engines — DuckDB, and
 * DataFusion, which Basin SQL runs (`scripts/datafusion_sql.py`) — for the
 * rows it should answer.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { LOCAL_CATALOG, type QueryPlan } from "@plovent/query";
import { type Made, madeEngine, madeFusionTables, type MadePerson } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import {
	comparable,
	datafusionWith,
	type FusionTable,
	hasDuckDb,
	hasUv,
} from "../../query/src/engines.fixture.ts";
import { compileSql } from "./compile.ts";
import {
	checkIncrementalEligibility,
	definitionFingerprint,
	eventTimeKey,
	GUARD_ALIAS,
	type IncrementalKeys,
	IncrementalFilterError,
	injectIncrementalFilter,
	middleBoundary,
	type Watermark,
	watermarkLiteral,
} from "./incremental.ts";
import { parseStatements, useParser } from "./parser.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const config = (incremental_key: string, unique_key: string[]): IncrementalKeys => ({
	incremental_key,
	unique_key,
});

const DAY_KEY = config("day", ["day"]);
const DAY_EVENT_KEY = config("day", ["day", "event"]);

const GROUPED =
	"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day";

describe("TestIncrementalEligibility", () => {
	it.each([
		["grouped_by_key", GROUPED, DAY_KEY],
		[
			"unique_key_covers_all_grouping_columns",
			"SELECT date_trunc('day', timestamp) AS day, event, count(*) AS c FROM events GROUP BY day, event",
			DAY_EVENT_KEY,
		],
		[
			"grouping_repeats_the_expression_instead_of_the_alias",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY date_trunc('day', timestamp)",
			DAY_KEY,
		],
		[
			"non_associative_aggregates_are_fine",
			"SELECT date_trunc('day', timestamp) AS day, count(DISTINCT person_id) AS people, " +
				"median(1) AS median FROM events GROUP BY day",
			DAY_KEY,
		],
		[
			"row_level_model_with_no_grouping",
			"SELECT uuid, timestamp FROM events",
			config("timestamp", ["uuid"]),
		],
		[
			"group_by_all_with_a_covering_unique_key",
			"SELECT date_trunc('day', timestamp) AS day, event, count(*) AS c FROM events GROUP BY ALL",
			DAY_EVENT_KEY,
		],
		[
			"order_by_in_a_subquery_is_a_no_op_without_a_limit",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM " +
				"(SELECT timestamp FROM events ORDER BY timestamp) GROUP BY day",
			DAY_KEY,
		],
		[
			"distinct_in_a_subquery_commutes_with_the_window_filter",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM " +
				"(SELECT DISTINCT timestamp FROM events) GROUP BY day",
			DAY_KEY,
		],
		[
			"limit_in_a_scalar_where_subquery_is_value_drift_not_a_row_source",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events " +
				"WHERE timestamp > (SELECT min(timestamp) FROM events LIMIT 1) GROUP BY day",
			DAY_KEY,
		],
		[
			"limit_in_an_in_subquery_is_value_drift_not_a_row_source",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events " +
				"WHERE event IN (SELECT event FROM events LIMIT 10) GROUP BY day",
			DAY_KEY,
		],
		[
			// HogQL's column CTE, `WITH (SELECT …) AS m`, is ClickHouse's: DataFusion's CTE is a
			// table, read here only as a scalar, which is the value PostHog's is.
			"limit_in_a_column_cte_is_a_scalar_not_a_row_source",
			"WITH m AS (SELECT min(timestamp) AS m FROM events LIMIT 1) " +
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events WHERE timestamp > (SELECT m FROM m) GROUP BY day",
			DAY_KEY,
		],
	] as Array<[string, string, IncrementalKeys]>)("test_eligible %s", (_name, query, keys) => {
		const result = checkIncrementalEligibility(query, keys);
		expect(result.eligible, result.blockers.join("; ")).toBe(true);
	});

	it.each([
		[
			"unique_key_misses_a_grouping_column",
			"SELECT date_trunc('day', timestamp) AS day, event, count(*) AS c FROM events GROUP BY day, event",
			DAY_KEY,
			"must include every GROUP BY column",
		],
		[
			"key_is_an_aggregate",
			"SELECT max(timestamp) AS day, count(*) AS c FROM events",
			DAY_KEY,
			"is an aggregate",
		],
		[
			"key_not_in_output",
			"SELECT event, count(*) AS c FROM events GROUP BY event",
			DAY_KEY,
			"not one of this query's output columns",
		],
		[
			"key_is_not_among_the_grouping_columns",
			"SELECT date_trunc('day', timestamp) AS day, date_trunc('hour', timestamp) AS hour, count(*) AS c " +
				"FROM events GROUP BY day",
			config("hour", ["day"]),
			"must be one of the GROUP BY columns",
		],
		["top_level_limit", `${GROUPED} LIMIT 10`, DAY_KEY, "LIMIT cannot be incremental"],
		["top_level_order_by", `${GROUPED} ORDER BY day`, DAY_KEY, "ORDER BY"],
		[
			"distinct_without_grouping",
			"SELECT DISTINCT date_trunc('day', timestamp) AS day FROM events",
			DAY_KEY,
			"SELECT DISTINCT",
		],
		["except_set_operation", `${GROUPED} EXCEPT ${GROUPED}`, DAY_KEY, "cannot be incremental"],
		[
			"window_function",
			"SELECT date_trunc('day', timestamp) AS day, row_number() OVER (ORDER BY timestamp) AS rn " +
				"FROM events GROUP BY day, timestamp",
			DAY_EVENT_KEY,
			"Window functions",
		],
		// DataFusion's parser reads PostHog's `SELECT FROM WHERE` as an empty SELECT from a
		// table named `WHERE`: this one stops before its condition.
		["unparseable", "SELECT FROM events WHERE", DAY_KEY, "could not be parsed"],
		[
			// GROUP BY ALL carries no explicit entries, so a check reading only `group_by`
			// would treat this as ungrouped and let an uncovered key through.
			"group_by_all_unique_key_misses_a_column",
			"SELECT date_trunc('day', timestamp) AS day, event, count(*) AS c FROM events GROUP BY ALL",
			DAY_KEY,
			"must include every GROUP BY column",
		],
		[
			// A group can pass the condition on one run and fail it on the next; the upsert
			// never deletes, so the stale row would stay forever.
			"having_on_the_outer_select",
			`${GROUPED} HAVING count(*) > 0`,
			DAY_KEY,
			"HAVING",
		],
		[
			"having_in_a_cte",
			"WITH t AS (SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events " +
				"GROUP BY day HAVING count(*) > 0) SELECT day, c FROM t",
			DAY_KEY,
			"HAVING",
		],
		[
			"limit_in_a_cte",
			"WITH t AS (SELECT timestamp FROM events LIMIT 100) " +
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM t GROUP BY day",
			DAY_KEY,
			"LIMIT inside a subquery or CTE",
		],
		[
			"limit_in_a_from_subquery",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM " +
				"(SELECT timestamp FROM events LIMIT 100) GROUP BY day",
			DAY_KEY,
			"LIMIT inside a subquery or CTE",
		],
		[
			"limit_in_a_join_source",
			"SELECT date_trunc('day', e.timestamp) AS day, count(*) AS c FROM events e " +
				"JOIN (SELECT distinct_id FROM events LIMIT 10) x ON e.distinct_id = x.distinct_id GROUP BY day",
			DAY_KEY,
			"LIMIT inside a subquery or CTE",
		],
		[
			"limit_two_subquery_levels_down",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM " +
				"(SELECT timestamp FROM (SELECT timestamp FROM events LIMIT 100)) GROUP BY day",
			DAY_KEY,
			"LIMIT inside a subquery or CTE",
		],
		[
			// Basin SQL refuses OFFSET anywhere, so a run never gets this far; the check says why first.
			"offset_in_a_subquery",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM " +
				"(SELECT timestamp FROM events OFFSET 5) GROUP BY day",
			DAY_KEY,
			"OFFSET inside a subquery or CTE",
		],
		[
			// ClickHouse's LIMIT BY, which DataFusion's parser reads and Basin SQL refuses.
			"limit_by_in_a_subquery",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM " +
				"(SELECT timestamp, event FROM events LIMIT 1 BY event) GROUP BY day",
			DAY_KEY,
			"LIMIT BY inside a subquery or CTE",
		],
		[
			// The row_number over full history changes for already-written rows as data
			// arrives, and those rows are never rewritten.
			"window_function_in_a_cte",
			"WITH t AS (SELECT timestamp, row_number() OVER (ORDER BY timestamp) AS rn FROM events) " +
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM t GROUP BY day",
			DAY_KEY,
			"Window functions",
		],
		[
			"except_inside_a_subquery",
			`SELECT day, c FROM ((${GROUPED}) EXCEPT (${GROUPED}))`,
			DAY_KEY,
			"EXCEPT",
		],
		[
			"rollup_in_a_subquery",
			"SELECT day, c FROM (SELECT date_trunc('day', timestamp) AS day, count(*) AS c " +
				"FROM events GROUP BY ROLLUP(day))",
			DAY_KEY,
			"GROUP BY ROLLUP",
		],
	] as Array<[string, string, IncrementalKeys, string]>)(
		"test_blocked %s",
		(_name, query, keys, expected) => {
			const result = checkIncrementalEligibility(query, keys);
			expect(result.eligible).toBe(false);
			expect(
				result.blockers.some((blocker) => blocker.includes(expected)),
				result.blockers.join("; "),
			).toBe(true);
		},
	);

	it("test_non_deterministic_function_warns_without_blocking", () => {
		const result = checkIncrementalEligibility(
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events WHERE timestamp < now() GROUP BY day",
			DAY_KEY,
		);
		expect(result.eligible).toBe(true);
		expect(result.warnings.some((warning) => warning.includes("now()"))).toBe(true);
	});

	it("test_key_behind_an_aggregating_cte_warns_that_it_will_not_prune", () => {
		// The filter still lands in the outer WHERE, so the result is correct, but it cannot
		// go through the inner GROUP BY and the run reads as much as a full refresh.
		const result = checkIncrementalEligibility(
			"WITH daily AS (SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day) " +
				"SELECT day, c FROM daily",
			config("day", ["day"]),
		);
		expect(result.eligible).toBe(true);
		expect(result.warnings.some((warning) => warning.includes("cannot be pushed down"))).toBe(true);
	});

	it("test_candidates_exclude_aggregates_and_span_union_branches", () => {
		const result = checkIncrementalEligibility(
			"SELECT date_trunc('day', timestamp) AS day, event, count(*) AS c FROM events GROUP BY day, event " +
				"UNION ALL " +
				"SELECT date_trunc('day', timestamp) AS day, 'other' AS other, count(*) AS c FROM events GROUP BY day",
			null,
		);
		expect(result.key_candidates).toEqual(["day"]);
	});

	it("test_the_same_construct_in_several_sources_reads_as_one_blocker", () => {
		const result = checkIncrementalEligibility(
			"WITH a AS (SELECT timestamp FROM events LIMIT 10), b AS (SELECT timestamp FROM events LIMIT 10) " +
				"SELECT date_trunc('day', a.timestamp) AS day, count(*) AS c FROM a JOIN b ON a.timestamp = b.timestamp " +
				"GROUP BY day",
			DAY_KEY,
		);
		expect(result.eligible).toBe(false);
		expect(result.blockers).toHaveLength(1);
	});
});

describe("TestStarExpansion", () => {
	/** PostHog's `Database()`: the tables every project has, here `events`, `persons` and `groups`. */
	const check = (query: string, keys: IncrementalKeys | null = null) =>
		checkIncrementalEligibility(query, keys, { tables: {} });

	it("test_star_over_a_table_expands_to_real_columns", () => {
		const result = check("SELECT * FROM events");
		expect(result.key_candidates).toContain("timestamp");
		expect(result.key_candidates).not.toContain("*");
	});

	it("test_aliased_star_expands_too", () => {
		const result = check("SELECT e.* FROM events e");
		expect(result.key_candidates).toContain("timestamp");
		expect(result.key_candidates).not.toContain("*");
	});

	it("test_expanded_candidates_still_intersect_union_branches", () => {
		const result = check("SELECT * FROM (SELECT 1 AS a, 2 AS b) UNION ALL SELECT 3 AS a, 4 AS c");
		expect(result.key_candidates).toEqual(["a"]);
	});

	it("test_an_aggregate_alongside_a_star_stays_excluded", () => {
		const result = check("SELECT *, count(*) AS c FROM events GROUP BY ALL");
		expect(result.key_candidates).toContain("timestamp");
		expect(result.key_candidates).not.toContain("c");
	});

	it("test_key_candidates_carry_coarse_types", () => {
		// Raw table columns resolve through the table's own types. Plovent's `uuid` is text
		// (API.md §6.2), as Basin SQL describes it, so it is tagged `string` where PostHog's
		// UUID column is `uuid`; neither can be the key.
		const result = check("SELECT event, timestamp, uuid, properties FROM events");
		expect(result.key_candidate_types.timestamp).toBe("datetime");
		expect(result.key_candidate_types.event).toBe("string");
		expect(result.key_candidate_types.uuid).toBe("string");
		expect(result.key_candidate_types.properties).toBe("json");
	});

	it("test_schema_expression_fields_are_typed_too", () => {
		// PostHog's person_id is a computed field; Plovent's is a column of `events`. Typed
		// either way, it stays out of the key picker.
		const result = check("SELECT person_id, timestamp FROM events");
		expect(result.key_candidate_types).toHaveProperty("person_id");
		expect(result.key_candidates).not.toContain("person_id");
		expect(result.unique_key_candidates).toContain("person_id");
	});

	it.each([
		["boolean", "SELECT timestamp, timestamp > now() AS flag FROM events", "flag"],
		["array", "SELECT timestamp, [1, 2] AS xs FROM events", "xs"],
		["tuple", "SELECT timestamp, (1, 2) AS pair FROM events", "pair"],
		["string", "SELECT timestamp, event FROM events", "event"],
		["uuid", "SELECT timestamp, uuid FROM events", "uuid"],
		["json", "SELECT timestamp, properties FROM events", "properties"],
	])(
		"test_columns_that_cannot_track_new_rows_are_not_key_candidates %s",
		(_name, query, column) => {
			const result = check(query);
			expect(result.key_candidates).not.toContain(column);
			expect(result.key_candidates).toContain("timestamp");
		},
	);

	it("test_strings_and_uuids_stay_available_for_the_unique_key", () => {
		// A grouped query's unique key must cover every GROUP BY column, and those are often
		// strings; UUIDs identify rows, which is equality, so they qualify too.
		const result = check(
			"SELECT date_trunc('day', timestamp) AS day, event, min(uuid) AS id, count(*) AS c " +
				"FROM events GROUP BY day, event",
		);
		expect(result.key_candidates).not.toContain("event");
		expect(result.unique_key_candidates).toContain("event");
		expect(result.unique_key_candidates).toContain("day");
		expect(result.unique_key_candidates).not.toContain("c");

		const flat = check("SELECT timestamp, uuid FROM events");
		expect(flat.unique_key_candidates).toContain("uuid");
		expect(flat.key_candidates).not.toContain("uuid");
	});

	it("test_without_a_database_types_are_unknown_and_nothing_is_filtered", () => {
		const result = checkIncrementalEligibility("SELECT timestamp, flag FROM events", null);
		expect(result.key_candidate_types).toEqual({});
		expect(result.key_candidates).toContain("flag");
		expect(result.unique_key_candidates).toEqual(result.key_candidates);
	});

	it.each([
		["no_database", "SELECT * FROM events", false],
		["unresolvable_table", "SELECT * FROM definitely_not_a_table", true],
	])(
		"test_falls_back_to_the_raw_asterisk_when_expansion_is_unavailable %s",
		(_name, query, useDatabase) => {
			const result = checkIncrementalEligibility(query, null, useDatabase ? { tables: {} } : {});
			expect(result.key_candidates).toEqual(["*"]);
		},
	);

	it("test_a_config_naming_an_expanded_column_passes", () => {
		const result = check("SELECT * FROM events", config("timestamp", ["uuid"]));
		expect(result.eligible, result.blockers.join("; ")).toBe(true);
	});

	it("test_without_a_database_a_config_on_a_star_query_passes_the_key_check", () => {
		// The star passes the key through, and the window's filter reads it by name the same
		// way at run time: blocking here would refuse a config the run can serve.
		const result = checkIncrementalEligibility(
			"SELECT * FROM events",
			config("timestamp", ["uuid"]),
		);
		expect(result.eligible, result.blockers.join("; ")).toBe(true);
	});

	it("test_grouping_columns_survive_resolution_for_the_coverage_check", () => {
		const result = check(
			"SELECT date_trunc('day', timestamp) AS day, event, count(*) AS c FROM events GROUP BY day, event",
			DAY_KEY,
		);
		expect(result.eligible).toBe(false);
		expect(
			result.blockers.some((blocker) => blocker.includes("must include every GROUP BY column")),
		).toBe(true);
	});

	it("test_grouping_by_the_inline_expression_still_matches_its_alias_on_the_resolved_ast", () => {
		const result = check(
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY date_trunc('day', timestamp)",
			DAY_KEY,
		);
		expect(result.eligible, result.blockers.join("; ")).toBe(true);
	});

	it("test_the_aggregating_cte_pushdown_warning_survives_resolution", () => {
		const result = check(
			"WITH daily AS (SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day) " +
				"SELECT day, c FROM daily",
			DAY_KEY,
		);
		expect(result.eligible).toBe(true);
		expect(result.warnings.some((warning) => warning.includes("cannot be pushed down"))).toBe(true);
	});
});

describe("eligibility, Plovent's", () => {
	it("refuses pipe syntax, which has no WHERE to carry the window", () => {
		for (const query of [
			"FROM events |> WHERE event = 'a' |> AGGREGATE count(*) AS c GROUP BY date_trunc('day', timestamp) AS day",
			"SELECT date_trunc('day', timestamp) AS day FROM events |> WHERE event = 'a'",
			"SELECT day FROM (FROM events |> SELECT date_trunc('day', timestamp) AS day)",
		]) {
			const result = checkIncrementalEligibility(query, DAY_KEY);
			expect(
				result.blockers.some((blocker) => blocker.startsWith("Pipe syntax")),
				query,
			).toBe(true);
		}
	});

	it("refuses a window whose start moves, where the query reads events", () => {
		const moving = checkIncrementalEligibility(GROUPED, DAY_KEY, { window: { from: "-30d" } });
		expect(moving.eligible).toBe(false);
		expect(moving.blockers).toEqual([
			"A window starting `-30d` cannot be incremental. Its start moves with every run, and the upsert never deletes, so rows the window leaves behind would stay in the table forever. Start it at a date, or at `all`.",
		]);
		for (const from of ["mStart", "-24h", undefined]) {
			expect(checkIncrementalEligibility(GROUPED, DAY_KEY, { window: { from } }).eligible).toBe(
				false,
			);
		}
		for (const from of ["all", "2026-01-01", "2026-01-01T00:00:00Z", 1_767_225_600_000]) {
			const fixed = checkIncrementalEligibility(GROUPED, DAY_KEY, { window: { from, to: "-1d" } });
			expect(fixed.eligible, String(from)).toBe(true);
		}
		// A window means nothing to a query of the people alone.
		const persons = checkIncrementalEligibility(
			"SELECT date_trunc('day', created_at) AS day, count(*) AS c FROM persons GROUP BY day",
			DAY_KEY,
			{ window: { from: "-30d" } },
		);
		expect(persons.eligible).toBe(true);
		// Through a CTE or a subquery, it is still the events'.
		const nested = checkIncrementalEligibility(
			"WITH e AS (SELECT * FROM events) SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM e GROUP BY day",
			DAY_KEY,
			{ window: { from: "-30d" } },
		);
		expect(nested.eligible).toBe(false);
	});

	it("reads QUALIFY and a named WINDOW as window functions", () => {
		for (const query of [
			`${GROUPED} QUALIFY row_number() OVER (ORDER BY day) = 1`,
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day WINDOW w AS (ORDER BY day)",
			"SELECT date_trunc('day', timestamp) AS day, sum(count(*)) OVER (PARTITION BY 1) AS c FROM events GROUP BY day",
		]) {
			const result = checkIncrementalEligibility(query, DAY_KEY);
			expect(
				result.blockers.some((blocker) => blocker.startsWith("Window functions")),
				query,
			).toBe(true);
		}
	});

	it("warns of DataFusion's clock and random calls, as written", () => {
		const result = checkIncrementalEligibility(
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c, max(random()) AS r FROM events " +
				"WHERE timestamp < CURRENT_TIMESTAMP AND timestamp > current_date - INTERVAL '1 day' AND uuid <> uuid() AND timestamp < today() GROUP BY day",
			null,
		);
		expect(result.eligible).toBe(true);
		expect(result.warnings).toEqual([
			"CURRENT_TIMESTAMP(), current_date(), random(), today(), uuid() makes each run depend on when it happened, so re-running a window can change rows it already wrote.",
		]);
	});

	it("blocks INTERSECT, MINUS, GROUPING SETS, CUBE, WITH ROLLUP and FETCH", () => {
		const cases: Array<[string, string]> = [
			[`${GROUPED} INTERSECT ${GROUPED}`, "INTERSECT cannot be incremental"],
			[`${GROUPED} EXCEPT ALL ${GROUPED}`, "EXCEPT ALL cannot be incremental"],
			[`${GROUPED} MINUS ${GROUPED}`, "MINUS cannot be incremental"],
			[
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY GROUPING SETS ((day), ())",
				"GROUP BY GROUPING SETS cannot be incremental",
			],
			[
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY CUBE(day)",
				"GROUP BY CUBE cannot be incremental",
			],
			[
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day WITH ROLLUP",
				"GROUP BY ROLLUP cannot be incremental",
			],
			[`${GROUPED} FETCH FIRST 3 ROWS ONLY`, "FETCH cannot be incremental"],
			[
				`(${GROUPED} LIMIT 5) UNION ALL ${GROUPED}`,
				"LIMIT cannot be incremental. A top-N within one window is not a top-N overall.",
			],
		];
		for (const [query, expected] of cases) {
			const result = checkIncrementalEligibility(query, DAY_KEY);
			expect(
				result.blockers.some((blocker) => blocker.startsWith(expected)),
				query,
			).toBe(true);
		}
		// UNION, deduplicating or not, is not blocked: each branch carries the window.
		expect(checkIncrementalEligibility(`${GROUPED} UNION ${GROUPED}`, DAY_KEY).eligible).toBe(true);
	});

	it("matches a GROUP BY by position, as DataFusion reads one", () => {
		const covered = checkIncrementalEligibility(
			"SELECT date_trunc('day', timestamp) AS day, event, count(*) AS c FROM events GROUP BY 1, 2",
			DAY_EVENT_KEY,
		);
		expect(covered.eligible, covered.blockers.join("; ")).toBe(true);
		const uncovered = checkIncrementalEligibility(
			"SELECT date_trunc('day', timestamp) AS day, event, count(*) AS c FROM events GROUP BY 1, 2",
			DAY_KEY,
		);
		expect(uncovered.blockers).toEqual([
			"The unique key must include every GROUP BY column. Add event, or rows that differ only by those columns will overwrite each other.",
		]);
	});

	it("says each of PostHog's messages in full", () => {
		expect(
			checkIncrementalEligibility(`${GROUPED} ORDER BY day LIMIT 3`, DAY_KEY).blockers,
		).toEqual([
			"LIMIT cannot be incremental. A top-N within one window is not a top-N overall.",
			"A top-level ORDER BY has no effect on a materialized table and cannot be incremental. Sort when you query the view instead.",
		]);
		expect(
			checkIncrementalEligibility("SELECT event, count(*) AS c FROM events GROUP BY event", {
				incremental_key: "day",
				unique_key: ["day", "hour"],
			}).blockers,
		).toEqual([
			'"day" is not one of this query\'s output columns, so there is nothing to filter new rows on.',
			"Unique key columns day, hour are not in the query's output.",
		]);
		expect(
			checkIncrementalEligibility("SELECT max(timestamp) AS day FROM events", DAY_KEY).blockers,
		).toEqual([
			'"day" is an aggregate, so it cannot be filtered before grouping. Pick a column the query groups by, or a plain timestamp column.',
		]);
		expect(
			checkIncrementalEligibility(
				"SELECT date_trunc('day', timestamp) AS day, date_trunc('hour', timestamp) AS hour, count(*) AS c FROM events GROUP BY day",
				config("hour", ["day", "hour"]),
			).blockers,
		).toEqual([
			'"hour" must be one of the GROUP BY columns. Otherwise a run would recompute only part of a group and overwrite the whole row with it.',
		]);
		expect(
			checkIncrementalEligibility(
				"SELECT date_trunc('day', timestamp) AS day FROM (SELECT timestamp FROM events OFFSET 5)",
				DAY_KEY,
			).blockers,
		).toEqual([
			"An OFFSET inside a subquery or CTE cannot be incremental. Which rows it lets through changes as data arrives, so a window cannot be recomputed to the same result.",
		]);
		expect(checkIncrementalEligibility(`${GROUPED} EXCEPT ${GROUPED}`, DAY_KEY).blockers[0]).toBe(
			"EXCEPT cannot be incremental. Removing a row on either side can add or remove output rows anywhere, so a window cannot be recomputed on its own.",
		);
		expect(checkIncrementalEligibility("SELECT 1; SELECT 2", DAY_KEY).blockers).toEqual([
			"This query could not be parsed: a view is one query, and this is 2 statements",
		]);
	});

	it("reads only the CTEs a FROM reads as row sources", () => {
		// One read nowhere, and one read only as a value, change no rows of the view.
		const result = checkIncrementalEligibility(
			"WITH unused AS (SELECT timestamp FROM events LIMIT 1), m AS (SELECT max(timestamp) AS m FROM events LIMIT 1) " +
				GROUPED.replace("GROUP BY", "WHERE timestamp <= (SELECT m FROM m) GROUP BY"),
			DAY_KEY,
		);
		expect(result.eligible, result.blockers.join("; ")).toBe(true);
	});

	it("types what DataFusion's calls and casts give, and the tables given", () => {
		const result = checkIncrementalEligibility(
			"SELECT CAST(timestamp AS DATE) AS d, date_part('day', timestamp) AS dom, CAST(1 AS BIGINT) AS n, " +
				"1.5 AS f, s.amount AS amount, properties.$browser AS browser, $session_id FROM events e JOIN stripe.charge s ON e.uuid = s.id",
			null,
			{
				tables: {
					"stripe.charge": [
						{ name: "id", type: "string" },
						{ name: "amount", type: "decimal" },
					],
				},
			},
		);
		expect(result.key_candidate_types).toEqual({
			d: "date",
			n: "integer",
			f: "float",
			amount: "decimal",
			browser: "string",
			session_id: "string",
		});
		expect(result.key_candidates).toEqual(["d", "dom", "n", "f", "amount"]);
	});
});

const SINCE: Watermark = { type: "datetime", value: "2026-08-01T00:00:00.000Z" };

type Tree = { [key: string]: unknown };
const obj = (value: unknown): Tree => value as Tree;

/** Without positions or tokens: what PostHog's `clear_locations` leaves. */
function cleared(node: unknown): unknown {
	if (Array.isArray(node)) return node.map(cleared);
	if (node === null || typeof node !== "object") return node;
	const out: Tree = {};
	for (const [key, value] of Object.entries(node)) {
		if (value === undefined || key === "span") continue;
		if (value !== null && typeof value === "object" && "token" in value && "span" in value)
			continue;
		out[key] = cleared(value);
	}
	return out;
}

/** The query a rewrite returns, parsed. */
const parsed = (sql: string): Tree => obj(obj(parseStatements(sql)[0]).Query);

/** The user's own query, unwrapped from the outer guard: its branches' SELECTs. */
function innerSelects(sql: string): Tree[] {
	const top = obj(obj(parsed(sql).body).Select);
	const from = obj((top.from as unknown[])[0]);
	const inner = obj(obj(obj(from.relation).Derived).subquery);
	const out: Tree[] = [];
	const walk = (body: Tree) => {
		if (body.Select) out.push(obj(body.Select));
		else if (body.SetOperation) {
			walk(obj(obj(body.SetOperation).left));
			walk(obj(obj(body.SetOperation).right));
		} else if (body.Query) walk(obj(obj(body.Query).body));
	};
	walk(obj(inner.body));
	return out;
}

/** A WHERE's terms: the AND at its top, each side. */
function whereTerms(select: Tree): Tree[] {
	const where = select.selection;
	if (where === undefined || where === null) return [];
	const terms: Tree[] = [];
	const split = (node: Tree) => {
		const op = node.BinaryOp ? obj(node.BinaryOp) : null;
		if (op && op.op === "And") {
			split(obj(op.left));
			split(obj(op.right));
		} else terms.push(node);
	};
	split(obj(where));
	return terms;
}

/** An expression parsed alone, `SELECT <expression>`. */
function expressionOf(text: string): unknown {
	const select = obj(obj(parsed(`SELECT ${text}`).body).Select);
	return obj((select.projection as unknown[])[0]).UnnamedExpr;
}

/** A field's names, as PostHog's `Field(chain=…)`: folded unless quoted. */
function chainOf(node: unknown): string[] {
	const tree = obj(node);
	const ident = (value: unknown) => {
		const one = obj(value);
		return one.quote_style ? String(one.value) : String(one.value).toLowerCase();
	};
	if (tree.Nested) return chainOf(tree.Nested);
	if (tree.Identifier) return [ident(tree.Identifier)];
	return (tree.CompoundIdentifier as unknown[]).map(ident);
}

describe("TestInjectIncrementalFilter", () => {
	it.each([
		[
			"aliased_expression",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day",
			"day",
			"date_trunc('day', timestamp)",
		],
		["bare_field", "SELECT timestamp, uuid FROM events", "timestamp", "timestamp"],
		[
			"qualified_field",
			"SELECT events.timestamp, events.uuid FROM events",
			"timestamp",
			"events.timestamp",
		],
	])("test_filters_on_the_key_defining_expression %s", (_name, query, key, expected) => {
		// The predicate targets the expression, not the alias: `date_trunc('day', timestamp) >=
		// watermark` pulls in every row of every touched day, so a bucket is recomputed whole.
		const sql = injectIncrementalFilter(query, { incremental_key: key, since: SINCE });
		const [inner, ...rest] = innerSelects(sql);
		expect(rest).toEqual([]);
		const terms = whereTerms(inner as Tree);
		expect(terms).toHaveLength(1);
		const predicate = obj((terms[0] as Tree).BinaryOp);
		expect(predicate.op).toBe("GtEq");
		expect(cleared(obj(predicate.left).Nested)).toEqual(cleared(expressionOf(expected)));
		expect(cleared(predicate.right)).toEqual(
			cleared(expressionOf("TIMESTAMP '2026-08-01 00:00:00.000'")),
		);
	});

	it("test_preserves_an_existing_where", () => {
		const sql = injectIncrementalFilter(
			"SELECT date_trunc('day', timestamp) AS day FROM events WHERE event = 'x' GROUP BY day",
			{ incremental_key: "day", since: SINCE },
		);
		const [inner] = innerSelects(sql);
		// The user's own filter survives alongside the injected one.
		expect(whereTerms(inner as Tree)).toHaveLength(2);
	});

	it("test_filters_every_union_branch", () => {
		// A branch without the filter would rescan all of history and write rows outside the window.
		const sql = injectIncrementalFilter(
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day " +
				"UNION ALL " +
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day",
			{ incremental_key: "day", since: SINCE },
		);
		const branches = innerSelects(sql);
		expect(branches).toHaveLength(2);
		for (const branch of branches) expect(whereTerms(branch)).toHaveLength(1);
	});

	it("test_wraps_the_result_in_an_output_guard", () => {
		// Even where the pushed-down predicate lands somewhere it is not fully honoured, no row
		// outside the window reaches the table.
		const sql = injectIncrementalFilter(
			"SELECT date_trunc('day', timestamp) AS day FROM events GROUP BY day",
			{ incremental_key: "day", since: SINCE },
		);
		const top = obj(obj(parsed(sql).body).Select);
		const relation = obj(obj((top.from as unknown[])[0]).relation);
		expect(obj(obj(obj(relation.Derived).alias).name).value).toBe(GUARD_ALIAS);
		expect(cleared(top.selection)).toEqual(
			cleared(expressionOf(`${GUARD_ALIAS}."day" >= TIMESTAMP '2026-08-01 00:00:00.000'`)),
		);
	});

	it("test_rejects_a_key_the_query_does_not_produce", () => {
		expect(() =>
			injectIncrementalFilter("SELECT event, count(*) AS c FROM events GROUP BY event", {
				incremental_key: "day",
				since: SINCE,
			}),
		).toThrow(IncrementalFilterError);
	});

	// `SELECT *` planned incremental but the filter must still find the key, by name. The
	// star's qualifier is kept: with a join in scope a bare name is ambiguous.
	it.each([
		["bare_star", "SELECT * FROM events", ["timestamp"]],
		["qualified_star", "SELECT e.* FROM events e", ["e", "timestamp"]],
		[
			"joined_qualified_star",
			"SELECT e.* FROM events e JOIN persons p ON e.person_id = p.id",
			["e", "timestamp"],
		],
		["star_union_branch", "SELECT * FROM events UNION ALL SELECT * FROM events", ["timestamp"]],
	])("test_a_star_select_filters_on_the_key_by_name %s", (_name, query, chain) => {
		const sql = injectIncrementalFilter(query, { incremental_key: "timestamp", since: SINCE });
		for (const branch of innerSelects(sql)) {
			const terms = whereTerms(branch);
			expect(terms).toHaveLength(1);
			const predicate = obj((terms[0] as Tree).BinaryOp);
			expect(chainOf(predicate.left)).toEqual(chain);
			expect(cleared(predicate.right)).toEqual(
				cleared(expressionOf("TIMESTAMP '2026-08-01 00:00:00.000'")),
			);
		}
	});
});

describe("the rewrite, Plovent's", () => {
	const since = (value: string): Watermark => ({ type: "datetime", value });

	it("edits the text in place: the rest exactly as written", () => {
		expect(
			injectIncrementalFilter(
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events WHERE event = 'a' OR event = 'b' GROUP BY day",
				{ incremental_key: "day", since: SINCE },
			),
		).toBe(
			"SELECT * FROM (\nSELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events WHERE (event = 'a' OR event = 'b') AND (date_trunc('day', timestamp)) >= TIMESTAMP '2026-08-01 00:00:00.000' GROUP BY day\n) AS __incremental WHERE __incremental.\"day\" >= TIMESTAMP '2026-08-01 00:00:00.000'",
		);
	});

	it("bounds a slice above as well, [since, until)", () => {
		expect(
			injectIncrementalFilter(GROUPED, {
				incremental_key: "day",
				since: since("2026-08-01T00:00:00Z"),
				until: since("2026-08-08T00:00:00Z"),
			}),
		).toBe(
			"SELECT * FROM (\nSELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events WHERE (date_trunc('day', timestamp)) >= TIMESTAMP '2026-08-01 00:00:00.000' AND (date_trunc('day', timestamp)) < TIMESTAMP '2026-08-08 00:00:00.000' GROUP BY day\n) AS __incremental WHERE __incremental.\"day\" >= TIMESTAMP '2026-08-01 00:00:00.000' AND __incremental.\"day\" < TIMESTAMP '2026-08-08 00:00:00.000'",
		);
		expect(
			injectIncrementalFilter("SELECT uuid, timestamp FROM events", {
				incremental_key: "timestamp",
				until: since("2026-08-08T00:00:00Z"),
			}),
		).toContain("WHERE (timestamp) < TIMESTAMP '2026-08-08 00:00:00.000'");
	});

	it("keeps the query's WITH in front, comments where they were, and drops its `;`", () => {
		const sql = injectIncrementalFilter(
			"-- daily counts\nWITH daily AS (SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day)\n" +
				"/* read */ SELECT day, c FROM daily -- every day\n;  -- done",
			{ incremental_key: "day", since: SINCE },
		);
		expect(sql).toBe(
			"-- daily counts\nWITH daily AS (SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day)\n" +
				"/* read */ SELECT * FROM (\nSELECT day, c FROM daily WHERE (day) >= TIMESTAMP '2026-08-01 00:00:00.000' -- every day\n\n) AS __incremental WHERE __incremental.\"day\" >= TIMESTAMP '2026-08-01 00:00:00.000'",
		);
	});

	it("puts a new WHERE after the FROM, before the clauses after it", () => {
		const sql = injectIncrementalFilter(
			"SELECT DISTINCT ON (d) date_trunc('day', e.timestamp) AS d, count(DISTINCT e.event) AS n FROM events e JOIN persons p ON e.person_id = p.id AND p.created_at IS NOT DISTINCT FROM p.created_at GROUP BY d HAVING count(*) > 1 WINDOW w AS (ORDER BY d) ORDER BY d",
			{ incremental_key: "d", since: SINCE },
		);
		expect(sql).toContain(
			"FROM events e JOIN persons p ON e.person_id = p.id AND p.created_at IS NOT DISTINCT FROM p.created_at WHERE (date_trunc('day', e.timestamp)) >= TIMESTAMP '2026-08-01 00:00:00.000' GROUP BY d",
		);
	});

	it("reads a key's expression whole, whatever is in it", () => {
		const sql = injectIncrementalFilter(
			"SELECT CASE WHEN event = 'a, b' THEN date_trunc('hour', timestamp) ELSE date_trunc(\"day\", timestamp) END AS \"Bucket\", (SELECT count(*) FROM persons) AS n FROM events",
			{ incremental_key: "Bucket", since: SINCE },
		);
		expect(sql).toContain(
			"FROM events WHERE (CASE WHEN event = 'a, b' THEN date_trunc('hour', timestamp) ELSE date_trunc(\"day\", timestamp) END) >= TIMESTAMP",
		);
		expect(sql).toContain('__incremental."Bucket" >=');
	});

	it("reads a column named as a clause is, where the query has no such clause", () => {
		expect(
			injectIncrementalFilter(
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM t WHERE window > 1 AND t.limit < 5 OR qualify = 'x' GROUP BY day ORDER BY day",
				{ incremental_key: "day", since: SINCE },
			),
		).toContain(
			"WHERE (window > 1 AND t.limit < 5 OR qualify = 'x') AND (date_trunc('day', timestamp)) >= TIMESTAMP '2026-08-01 00:00:00.000' GROUP BY day ORDER BY day",
		);
	});

	it("refuses what it misreads rather than run it: a column named as a clause the query has", () => {
		expect(() =>
			injectIncrementalFilter(
				"SELECT timestamp FROM events WHERE event = 'a' AND limit > 1 LIMIT 5",
				{ incremental_key: "timestamp", since: SINCE },
			),
		).toThrow(/does not read back as it was meant/);
	});

	it("writes each watermark type's literal", () => {
		const where = (watermark: Watermark) =>
			injectIncrementalFilter("SELECT k FROM t", { incremental_key: "k", since: watermark });
		expect(where({ type: "date", value: "2026-08-01" })).toContain(
			"WHERE (k) >= DATE '2026-08-01'",
		);
		expect(where({ type: "int", value: 42 })).toContain("WHERE (k) >= 42");
		expect(where({ type: "int", value: -5 })).toContain("WHERE (k) >= (-5)");
		expect(where({ type: "int", value: "123456789012345678901" })).toContain(
			"WHERE (k) >= 123456789012345678901",
		);
		expect(where({ type: "float", value: 42.5 })).toContain("WHERE (k) >= 42.5");
		expect(where({ type: "string", value: "it's" })).toContain("WHERE (k) >= 'it''s'");
	});

	it("refuses a key that aggregates, and pipe syntax", () => {
		expect(() =>
			injectIncrementalFilter("SELECT max(timestamp) AS day FROM events", {
				incremental_key: "day",
				since: SINCE,
			}),
		).toThrow(/is an aggregate/);
		expect(() =>
			injectIncrementalFilter("FROM events |> SELECT timestamp", {
				incremental_key: "timestamp",
				since: SINCE,
			}),
		).toThrow(IncrementalFilterError);
	});
});

describe("what the guard reads (compile.ts)", () => {
	const window = { from: new Date("2026-01-01T00:00:00Z"), to: new Date("2026-01-05T00:00:00Z") };
	const planOf = (query: string) => compileSql({ query, project_id: "p", window }).plan;

	it("reads what the plain view reads: its `*` is over a subquery, not over `events`", () => {
		const plain = planOf(GROUPED);
		const guarded = planOf(
			injectIncrementalFilter(GROUPED, { incremental_key: "day", since: SINCE }),
		);
		expect([...guarded.reads].sort()).toEqual([...plain.reads].sort());
		expect(guarded.tables).toEqual(plain.tables);
		expect(guarded.tables).not.toContain("person_overrides");
		expect(guarded.scans?.map((scan) => [...scan.columns].sort())).toEqual(
			plain.scans?.map((scan) => [...scan.columns].sort()),
		);
	});

	it("still reads every column where a `*` stands for the events'", () => {
		const every = planOf("SELECT * FROM events").reads.length;
		expect(planOf("SELECT e.* FROM events e").reads).toHaveLength(every);
		expect(planOf("SELECT * FROM events e JOIN (SELECT 1 AS one) x ON true").reads).toHaveLength(
			every,
		);
		expect(
			planOf("SELECT x.* FROM events e JOIN (SELECT event FROM events) x ON true").reads,
		).not.toHaveLength(every);
		expect(planOf("SELECT * FROM (SELECT event FROM events)").tables).not.toContain(
			"person_overrides",
		);
	});
});

describe("watermark literals", () => {
	it("writes an instant in UTC, to the millisecond, a finer one cut down", () => {
		expect(watermarkLiteral({ type: "datetime", value: "2026-08-01T12:30:00.123456Z" })).toBe(
			"TIMESTAMP '2026-08-01 12:30:00.123'",
		);
		expect(watermarkLiteral({ type: "datetime", value: "2026-08-01T12:30:00+02:00" })).toBe(
			"TIMESTAMP '2026-08-01 10:30:00.000'",
		);
		expect(watermarkLiteral({ type: "datetime", value: "2026-08-01 12:30:00" })).toBe(
			"TIMESTAMP '2026-08-01 12:30:00.000'",
		);
	});

	it.each([
		[{ type: "datetime", value: "yesterday" }],
		[{ type: "datetime", value: "2026-08-01'; --" }],
		[{ type: "datetime", value: "2026-02-30T00:00:00Z" }],
		[{ type: "datetime", value: "2026-08-01T24:00:00Z" }],
		[{ type: "date", value: "2026-02-30" }],
		[{ type: "date", value: "2026-08-01' OR '1'='1" }],
		[{ type: "int", value: 2 ** 60 }],
		[{ type: "int", value: 1.5 }],
		[{ type: "int", value: "1; DROP" }],
		[{ type: "float", value: Number.NaN }],
		[{ type: "string", value: 5 }],
	] as Array<[Watermark]>)("refuses %j", (watermark) => {
		expect(() => watermarkLiteral(watermark)).toThrow(IncrementalFilterError);
	});

	it("quotes a string as itself, a quote doubled, whatever it holds", () => {
		expect(watermarkLiteral({ type: "string", value: "' OR '1'='1" })).toBe("''' OR ''1''=''1'");
		expect(watermarkLiteral({ type: "string", value: "a\\" })).toBe("'a\\'");
	});
});

describe("event time", () => {
	it.each([
		[
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day",
			"day",
			"day",
		],
		["SELECT DATE_TRUNC('HOUR', e.timestamp) AS h FROM events e", "h", "hour"],
		["SELECT timestamp, uuid FROM events", "timestamp", null],
		[
			"SELECT e.timestamp, e.uuid FROM events e JOIN persons p ON e.person_id = p.id",
			"timestamp",
			null,
		],
		["SELECT * FROM events", "timestamp", null],
		["SELECT e.* FROM events e", "timestamp", null],
		[
			"SELECT date_trunc('week', timestamp) AS w FROM events WHERE event = 'a' UNION ALL SELECT date_trunc('week', timestamp) AS w FROM events",
			"w",
			"week",
		],
	])("%s: %s is event time, to the %s", (query, key, unit) => {
		expect(eventTimeKey(query, key)).toEqual({ unit });
	});

	it.each([
		["SELECT created_at AS ts FROM events", "ts"],
		["SELECT date_trunc('day', created_at) AS day FROM persons", "day"],
		["WITH x AS (SELECT * FROM events) SELECT date_trunc('day', timestamp) AS day FROM x", "day"],
		["SELECT date_trunc('day', timestamp + INTERVAL '1 hour') AS day FROM events", "day"],
		["SELECT CAST(timestamp AS DATE) AS day FROM events", "day"],
		["SELECT date_bin(INTERVAL '1 day', timestamp) AS day FROM events", "day"],
		["SELECT date_trunc('fortnight', timestamp) AS day FROM events", "day"],
		[
			"SELECT date_trunc('day', timestamp) AS t FROM events UNION ALL SELECT date_trunc('hour', timestamp) AS t FROM events",
			"t",
		],
		[
			"SELECT date_trunc('day', a.timestamp) AS day FROM events a JOIN events b ON a.uuid = b.uuid",
			"day",
		],
		["SELECT p.* FROM events e JOIN persons p ON e.person_id = p.id", "timestamp"],
		["SELECT uuid FROM events", "timestamp"],
		["SELECT FROM events WHERE", "timestamp"],
	])("%s: %s is not", (query, key) => {
		expect(eventTimeKey(query, key)).toBeNull();
	});

	const at = (iso: string) => Date.parse(iso);
	it.each([
		// The whole unit nearest the middle, strictly inside: a day of three, at midnight UTC.
		["2026-08-01T00:00:00Z", "2026-08-04T00:00:00Z", "day", "2026-08-02T00:00:00.000Z"],
		["2026-08-01T13:00:00Z", "2026-08-03T01:00:00Z", "day", "2026-08-02T00:00:00.000Z"],
		["2026-08-01T00:00:00Z", "2026-08-01T00:00:03Z", null, "2026-08-01T00:00:01.000Z"],
		["2026-08-01T10:20:00Z", "2026-08-01T13:00:00Z", "hour", "2026-08-01T12:00:00.000Z"],
		// A week from its Monday, as DataFusion's `date_trunc` cuts one: 2026-08-03 is a Monday.
		["2026-07-29T00:00:00Z", "2026-08-12T00:00:00Z", "week", "2026-08-03T00:00:00.000Z"],
		["2026-01-15T00:00:00Z", "2026-04-15T00:00:00Z", "month", "2026-03-01T00:00:00.000Z"],
		["2026-01-01T00:00:00Z", "2026-12-31T00:00:00Z", "quarter", "2026-07-01T00:00:00.000Z"],
		["2024-06-01T00:00:00Z", "2026-06-01T00:00:00Z", "year", "2025-01-01T00:00:00.000Z"],
		// From the epoch, as a window `from: "all"` starts.
		["1970-01-01T00:00:00Z", "1970-01-03T00:00:00Z", "day", "1970-01-02T00:00:00.000Z"],
	] as const)("[%s, %s) is cut at a whole %s: %s", (from, to, unit, cut) => {
		const boundary = middleBoundary(at(from), at(to), unit);
		expect(boundary === null ? null : new Date(boundary).toISOString()).toBe(cut);
	});

	it("does not cut a range of one unit, or part of one", () => {
		expect(
			middleBoundary(at("2026-08-01T00:00:00Z"), at("2026-08-02T00:00:00Z"), "day"),
		).toBeNull();
		expect(
			middleBoundary(at("2026-08-01T03:00:00Z"), at("2026-08-01T20:00:00Z"), "day"),
		).toBeNull();
		expect(
			middleBoundary(at("2026-08-03T00:00:00Z"), at("2026-08-10T00:00:00Z"), "week"),
		).toBeNull();
		expect(
			middleBoundary(at("2026-08-01T00:00:00Z"), at("2026-08-01T00:00:00.900Z"), null),
		).toBeNull();
		expect(
			middleBoundary(at("2026-08-02T00:00:00Z"), at("2026-08-01T00:00:00Z"), "day"),
		).toBeNull();
	});
});

describe("TestIncrementalConfig, its fingerprint cases", () => {
	const QUERY = {
		query: "SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day",
	};
	const CONFIG = { incremental_key: "day", unique_key: ["day"], lookback_seconds: 0 };

	it("test_fingerprint_ignores_formatting_but_not_meaning", async () => {
		// Reformatting must not rebuild a large table; a real edit must.
		const reformatted = {
			query:
				"SELECT\n  date_trunc('day', timestamp) AS day,\n  count(*) AS c\n-- a note\nFROM events\nGROUP BY day",
		};
		const edited = { query: `${QUERY.query} HAVING c > 1` };
		expect(await definitionFingerprint(QUERY, CONFIG)).toBe(
			await definitionFingerprint(reformatted, CONFIG),
		);
		expect(await definitionFingerprint(QUERY, CONFIG)).not.toBe(
			await definitionFingerprint(edited, CONFIG),
		);
	});

	it("test_fingerprint_covers_the_config", async () => {
		// Changing what the key means changes what the stored rows mean, so it must rebuild.
		const other = { incremental_key: "day", unique_key: ["day", "event"] };
		expect(await definitionFingerprint(QUERY, CONFIG)).not.toBe(
			await definitionFingerprint(QUERY, other),
		);
	});

	it("test_a_lookback_change_alone_does_not_force_a_rebuild", async () => {
		// The lookback changes how far future runs re-read, not what the stored rows mean.
		const wider = { ...CONFIG, lookback_seconds: CONFIG.lookback_seconds + 3600 };
		expect(await definitionFingerprint(QUERY, CONFIG)).toBe(
			await definitionFingerprint(QUERY, wider),
		);
	});

	it("test_fingerprint_ignores_unique_key_order", async () => {
		const a = { incremental_key: "day", unique_key: ["day", "event"] };
		const b = { incremental_key: "day", unique_key: ["event", "day"] };
		expect(await definitionFingerprint(QUERY, a)).toBe(await definitionFingerprint(QUERY, b));
	});

	it("test_fingerprint_of_an_unparseable_query_is_none", async () => {
		// DataFusion's parser reads `SELECT FROM WHERE` itself, as a SELECT of nothing.
		expect(await definitionFingerprint({ query: "SELECT FROM events WHERE" }, CONFIG)).toBeNull();
		expect(await definitionFingerprint({}, CONFIG)).toBeNull();
		expect(await definitionFingerprint(null, CONFIG)).toBeNull();
	});
});

describe("the fingerprint, Plovent's", () => {
	const CONFIG = { incremental_key: "day", unique_key: ["day"] };
	const of = (query: string, window?: unknown, timezone?: unknown) =>
		definitionFingerprint({ query, window, timezone }, CONFIG);

	it("is SHA-256, hex", async () => {
		expect(await of(GROUPED)).toMatch(/^[0-9a-f]{64}$/);
	});

	it("ignores keyword case, function name case, an `AS` and a trailing `;`", async () => {
		const plain = await of(GROUPED);
		expect(
			await of("select DATE_TRUNC('day', timestamp) as day, COUNT(*) c from events group by day;"),
		).toBe(plain);
		expect(await of(GROUPED.replace("FROM events", "FROM events AS e"))).toBe(
			await of(GROUPED.replace("FROM events", "FROM events e")),
		);
	});

	it("changes with what the query reads: names, values, a property's case, the window and zone", async () => {
		const plain = await of(GROUPED);
		for (const changed of [
			GROUPED.replace("'day'", "'hour'"),
			GROUPED.replace("count(*)", "count(DISTINCT person_id)"),
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events WHERE properties.$Browser = 'x' GROUP BY day",
		]) {
			expect(await of(changed), changed).not.toBe(plain);
		}
		expect(
			await of(
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events WHERE properties.$Browser = 'x' GROUP BY day",
			),
		).not.toBe(
			await of(
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events WHERE properties.$browser = 'x' GROUP BY day",
			),
		);
		expect(await of(GROUPED, { from: "2026-01-01" })).not.toBe(await of(GROUPED, { from: "all" }));
		expect(await of(GROUPED, { from: "2026-01-01" }, "UTC")).not.toBe(
			await of(GROUPED, { from: "2026-01-01" }, "Europe/Berlin"),
		);
		expect(await of(GROUPED, { to: "-1d", from: "all" })).toBe(
			await of(GROUPED, { from: "all", to: "-1d" }),
		);
	});
});

/**
 * Events over four days, each a different count, in both engines: what a
 * rewrite's window must cut whole.
 */
const EVENTS: Made[] = [
	{ person: "p1", event: "a", at: "2026-01-01 08:00:00" },
	{ person: "p2", event: "a", at: "2026-01-01 09:00:00" },
	{ person: "p3", event: "b", at: "2026-01-01 23:59:59" },
	{ person: "p1", event: "a", at: "2026-01-02 00:00:00" },
	{ person: "p2", event: "b", at: "2026-01-02 12:00:00" },
	{ person: "p1", event: "a", at: "2026-01-03 01:00:00" },
	{ person: "p2", event: "c", at: "2026-01-03 02:00:00" },
	{ person: "p3", event: "c", at: "2026-01-03 03:00:00" },
	{ person: "p4", event: "b", at: "2026-01-03 04:00:00" },
	{ person: "p1", event: "a", at: "2026-01-04 10:00:00" },
];

/** The people the events are by, as events' `person_id` names them. */
const PERSONS: MadePerson[] = ["p1", "p2", "p3", "p4"].map((key) => ({ key, id: `p-${key}` }));

const WINDOW = { from: new Date("2026-01-01T00:00:00Z"), to: new Date("2026-01-05T00:00:00Z") };

/**
 * The tables as DataFusion takes them: `events` with every column the virtual
 * table reads (`variables.test.ts`'s), the overrides by project, which the
 * guard's `*` reads `person_id` through, and the people.
 */
function fusionTables(): Record<string, FusionTable> {
	const made = madeFusionTables(EVENTS);
	const events = made.events as FusionTable;
	const overrides = made.person_overrides as FusionTable;
	const more: Record<string, "string" | "timestamp"> = {
		project_id: "string",
		ingested_at: "timestamp",
		person_mode: "string",
		window_id: "string",
		elements_chain: "string",
		decision_id: "string",
		sample_interval: "string",
		lib: "string",
		lib_version: "string",
		referrer: "string",
	};
	const columns = { ...events.columns };
	for (const [name, type] of Object.entries(more)) if (!(name in columns)) columns[name] = type;
	return {
		...made,
		person_overrides: { ...overrides, columns: { ...overrides.columns, project_id: "string" } },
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
				last_seen_at: "timestamp",
			},
			rows: PERSONS.map((person) => ({
				project_id: "test",
				id: person.id,
				key: person.key,
				version: 0,
				properties: "{}",
				is_deleted: false,
				created_at: "2020-01-01 00:00:00",
				is_identified: true,
				last_seen_at: null,
			})),
		},
		events: {
			columns,
			// Each row its own project's, as `madeFusionTables` says: another's sharing the table too.
			rows: events.rows.map((row) => ({
				...row,
				ingested_at: row.__ingest_ts,
				person_mode: "full",
			})),
		},
	};
}

describe.skipIf(!hasDuckDb() || !hasUv())("each rewrite, run in both engines", () => {
	const { engine, done } = madeEngine(EVENTS, [], PERSONS);
	afterAll(done);
	const tables = fusionTables();

	const plan = (text: string, dialect: "duckdb" | "r2sql"): QueryPlan =>
		compileSql(
			{ query: text, project_id: "test", window: WINDOW, limit: 1000 },
			{ catalog: LOCAL_CATALOG, dialect },
		).plan;
	const picked = (rows: Array<Record<string, unknown>>, columns?: string[]) =>
		comparable(
			columns
				? rows.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])))
				: rows,
		);

	/**
	 * The rewrite, compiled for each engine and run in both: its rows, as both give them,
	 * `columns` of them where given.
	 */
	async function both(
		query: string,
		options: Parameters<typeof injectIncrementalFilter>[1],
		columns?: string[],
	) {
		const text = injectIncrementalFilter(query, options);
		const duck = picked((await engine.run(plan(text, "duckdb"))).rows, columns);
		const fusion = picked(datafusionWith(plan(text, "r2sql").sql, tables), columns);
		expect(fusion).toEqual(duck);
		return duck;
	}

	const day = (value: string): Watermark => ({ type: "datetime", value: `${value}T00:00:00Z` });

	// PostHog's filter cases (`TestInjectIncrementalFilter`), each run: what a rewrite answers
	// is exactly the query's own rows whose key is at or past the watermark, whole buckets and all.
	it.each([
		[
			"aliased_expression",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day",
			"day",
			["day", "c"],
		],
		["bare_field", "SELECT timestamp, uuid FROM events", "timestamp", ["timestamp", "uuid"]],
		[
			"qualified_field",
			"SELECT events.timestamp, events.uuid FROM events",
			"timestamp",
			["timestamp", "uuid"],
		],
		[
			"preserves_an_existing_where",
			"SELECT date_trunc('day', timestamp) AS day FROM events WHERE event = 'a' GROUP BY day",
			"day",
			["day"],
		],
		[
			"filters_every_union_branch",
			"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day " +
				"UNION ALL " +
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day",
			"day",
			["day", "c"],
		],
		[
			"wraps_the_result_in_an_output_guard",
			"SELECT date_trunc('day', timestamp) AS day FROM events GROUP BY day",
			"day",
			["day"],
		],
		["bare_star", "SELECT * FROM events", "timestamp", ["timestamp", "uuid"]],
		["qualified_star", "SELECT e.* FROM events e", "timestamp", ["timestamp", "uuid"]],
		[
			"joined_qualified_star",
			"SELECT e.* FROM events e JOIN persons p ON e.person_id = p.id",
			"timestamp",
			["timestamp", "uuid"],
		],
		[
			"star_union_branch",
			"SELECT * FROM events UNION ALL SELECT * FROM events",
			"timestamp",
			["timestamp", "uuid"],
		],
	])(
		"PostHog's %s answers the query's own rows from the watermark on",
		async (_name, query, key, columns) => {
			const since = "2026-01-03 00:00:00";
			const own = (await engine.run(plan(query, "duckdb"))).rows;
			const expected = picked(
				own.filter((row) => String(row[key]) >= since),
				columns,
			);
			expect(expected.length).toBeGreaterThan(0);
			expect(
				await both(query, { incremental_key: key, since: day("2026-01-03") }, columns),
			).toEqual(expected);
		},
	);

	it("keeps each day whole from the watermark on, and nothing before", async () => {
		expect(await both(GROUPED, { incremental_key: "day", since: day("2026-01-02") })).toEqual([
			{ day: "2026-01-02 00:00:00", c: 2 },
			{ day: "2026-01-03 00:00:00", c: 4 },
			{ day: "2026-01-04 00:00:00", c: 1 },
		]);
	});

	it("cuts a slice [since, until) of whole days", async () => {
		expect(
			await both(GROUPED, {
				incremental_key: "day",
				since: day("2026-01-02"),
				until: day("2026-01-04"),
			}),
		).toEqual([
			{ day: "2026-01-02 00:00:00", c: 2 },
			{ day: "2026-01-03 00:00:00", c: 4 },
		]);
	});

	it("keeps the author's OR together, in every branch of a union", async () => {
		expect(
			await both(
				"SELECT date_trunc('day', timestamp) AS day, event, count(*) AS c FROM events WHERE event = 'a' OR event = 'b' GROUP BY day, event " +
					"UNION ALL SELECT date_trunc('day', timestamp) AS day, event, count(*) AS c FROM events WHERE event = 'c' GROUP BY day, event",
				{ incremental_key: "day", since: day("2026-01-03") },
			),
		).toEqual([
			{ day: "2026-01-03 00:00:00", event: "a", c: 1 },
			{ day: "2026-01-03 00:00:00", event: "b", c: 1 },
			{ day: "2026-01-03 00:00:00", event: "c", c: 2 },
			{ day: "2026-01-04 00:00:00", event: "a", c: 1 },
		]);
	});

	it("reads a star's key by name, and a row-level key to the second", async () => {
		const rows = await both(
			"SELECT e.* FROM events e",
			{ incremental_key: "timestamp", since: { type: "datetime", value: "2026-01-03T02:00:00Z" } },
			["event", "timestamp"],
		);
		expect(rows).toEqual([
			{ event: "a", timestamp: "2026-01-04 10:00:00" },
			{ event: "b", timestamp: "2026-01-03 04:00:00" },
			{ event: "c", timestamp: "2026-01-03 02:00:00" },
			{ event: "c", timestamp: "2026-01-03 03:00:00" },
		]);
	});

	it("filters through the query's own CTE, its WITH kept in front", async () => {
		expect(
			await both(
				"WITH daily AS (SELECT date_trunc('day', timestamp) AS day, count(*) AS c FROM events GROUP BY day) SELECT day, c FROM daily",
				{ incremental_key: "day", since: day("2026-01-03") },
			),
		).toEqual([
			{ day: "2026-01-03 00:00:00", c: 4 },
			{ day: "2026-01-04 00:00:00", c: 1 },
		]);
	});

	it("compares a date key with a date, an integer one with a number", async () => {
		expect(
			await both("SELECT CAST(timestamp AS DATE) AS day, count(*) AS c FROM events GROUP BY day", {
				incremental_key: "day",
				since: { type: "date", value: "2026-01-03" },
			}),
		).toEqual([
			{ day: "2026-01-03", c: 4 },
			{ day: "2026-01-04", c: 1 },
		]);
		expect(
			await both(
				"SELECT CAST(date_part('day', timestamp) AS BIGINT) AS dom, count(*) AS c FROM events GROUP BY dom",
				{
					incremental_key: "dom",
					since: { type: "int", value: 2 },
					until: { type: "int", value: 4 },
				},
			),
		).toEqual([
			{ dom: 2, c: 2 },
			{ dom: 3, c: 4 },
		]);
	});

	it("compares a string key with its value, whatever it holds", async () => {
		expect(
			await both("SELECT event, count(*) AS c FROM events GROUP BY event", {
				incremental_key: "event",
				since: { type: "string", value: "b' OR '1'='1" },
			}),
		).toEqual([{ event: "c", c: 2 }]);
	});

	it("runs with comments, a trailing `;`, and the clauses after WHERE", async () => {
		expect(
			await both(
				"SELECT date_trunc('day', timestamp) AS day, count(*) AS c -- per day\nFROM events /* all */ GROUP BY day HAVING count(*) > 1;",
				{ incremental_key: "day", since: day("2026-01-02") },
			),
		).toEqual([
			{ day: "2026-01-02 00:00:00", c: 2 },
			{ day: "2026-01-03 00:00:00", c: 4 },
		]);
	});
});
