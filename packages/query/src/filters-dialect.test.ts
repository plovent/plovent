/**
 * Property filters in DataFusion, Basin SQL's engine: `filters.test.ts`'s
 * cases, held to PostHog's in `posthog/hogql/test/test_property.py` at
 * `019dfc5109` that read a property by its definition's type
 * (`filters.fixture.ts`), over the rows DuckDB answers from, keeping the
 * rows PostHog keeps. Each filter's SQL is checked against the dialect too,
 * and keeps every read to its project. plovent's own differences are
 * `filters.test.ts`'s: no definition is made, the rows are asked for where
 * PostHog prints an expression or counts, and a date filter's value is read
 * on the project's clock, as the API reads it.
 */

import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { datafusionWith, type FusionTable, hasUv } from "./engines.fixture.ts";
import {
	FILTER_CASES,
	FILTER_EVENTS,
	FILTER_GROUPS,
	filterPlan,
	keptOf,
} from "./filters.fixture.ts";
import { madeFusionTables } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";

describe("property filters' SQL, as Basin SQL takes it", () => {
	for (const c of FILTER_CASES) {
		it(c.name, () => {
			for (const [filter] of c.asks) {
				const plan = filterPlan(c, filter, { project: "test", dialect: "r2sql" });
				expect(checkDialect(plan.sql), JSON.stringify(filter)).toEqual([]);
				expect(unkept(plan), JSON.stringify(filter)).toEqual([]);
			}
		});
	}
});

/** The made events, with when each arrived, which a list orders its ties by: as `madeEngine` writes them. */
function withArrivals(tables: Record<string, FusionTable>): Record<string, FusionTable> {
	const events = tables.events as FusionTable;
	return {
		...tables,
		events: {
			columns: { ...events.columns, ingested_at: "timestamp" },
			rows: events.rows.map((row) => ({ ...row, ingested_at: row.timestamp })),
		},
	};
}

describe.skipIf(!hasUv())(
	"property filters in DataFusion, as PostHog's typed reads keep rows",
	() => {
		const tables = withArrivals(madeFusionTables(FILTER_EVENTS, FILTER_GROUPS));
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "r2sql" } as const;

		for (const rule of new Set(FILTER_CASES.map((c) => c.rule))) {
			describe(rule, () => {
				for (const c of FILTER_CASES.filter((one) => one.rule === rule)) {
					it(c.name, () => {
						for (const [filter, kept] of c.asks) {
							const rows = datafusionWith(filterPlan(c, filter, local).sql, tables);
							expect(keptOf(rows), JSON.stringify(filter)).toEqual([...kept].sort());
						}
					});
				}
			});
		}
	},
);
