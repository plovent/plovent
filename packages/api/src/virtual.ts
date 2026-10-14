/**
 * `GET /v0/schema`: the tables SQL reads (API.md §6.2), described from the
 * definitions `@plovent/sql` makes them from, so the description cannot
 * say something the SQL does not do.
 */

import type { SqlView } from "@plovent/query";
import type { ViewWithRun } from "@plovent/warehouse";
import {
	hasParser,
	PROMOTED,
	PROPERTY_ACCESS,
	VIRTUAL_TABLES,
	type WarehouseTableRef,
} from "@plovent/sql";

/**
 * The whole description `GET /v0/schema` answers; with the project's synced
 * tables, as SQL reads them (§5.27), and the views over them, `exchange_rate`
 * and the revenue views (§5.35).
 */
export function sqlSchema(
	warehouse: readonly WarehouseTableRef[] = [],
	views: readonly SqlView[] = [],
	own: readonly ViewWithRun[] = [],
) {
	return {
		dialect:
			"R2 SQL, which is Apache DataFusion's: PostgreSQL-flavoured standard SQL, with SQL's pipe syntax",
		available: hasParser(),
		tables: VIRTUAL_TABLES,
		warehouse_tables: warehouse.map((table) => ({
			name: table.name,
			keys: table.keys,
			columns: table.columns,
		})),
		revenue_views: views.map((view) => ({
			name: view.name,
			description: view.description,
			columns: view.columns,
		})),
		// The project's own views (§5.37), by name: never a materialized one's table.
		views: own.map(({ view }) => ({
			name: view.name,
			description: view.description ?? "",
			materialized: view.is_materialized && view.table !== null,
			columns: view.columns,
		})),
		property_access: PROPERTY_ACCESS,
		promoted: Object.entries(PROMOTED).map(([property, column]) => ({ property, column })),
	};
}
