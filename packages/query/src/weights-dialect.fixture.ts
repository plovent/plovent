/**
 * The events table as DataFusion is handed it, with `sample_interval`
 * (`common.ts`'s `weight`): the made tables (`made.fixture.ts`) have no such
 * column, and a question that weighs its events reads it. Null unless said,
 * as a project that does not sample writes it; or each event's person's
 * weight, as `weights.fixture.ts` gives the DuckDB side.
 */

import type { FusionTable } from "./engines.fixture.ts";

/** An events row's weight, by its person's key: null for none. */
export type RowWeight = (personKey: string) => number | null;

/** The tables, the events table's rows each with a `sample_interval`. */
export function weighable(
	tables: Record<string, FusionTable>,
	weightOf: RowWeight = () => null,
): Record<string, FusionTable> {
	const events = tables.events;
	if (!events || "sample_interval" in events.columns) return tables;
	return {
		...tables,
		events: {
			columns: { ...events.columns, sample_interval: "int" },
			rows: events.rows.map((row) => ({
				...row,
				sample_interval: weightOf(String(row.person_key)),
			})),
		},
	};
}
