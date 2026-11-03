/**
 * Weighted percentiles, exact in both engines: what DuckDB's `quantile_cont`
 * gives over every row repeated as many times as it is weighted (API.md
 * §3.10, `common.ts`'s `weight`), where no aggregate takes a weight in
 * DuckDB and R2 SQL's `approx_percentile_cont` is approximate. Every
 * question with a median or another percentile of weighted events, people,
 * sessions, times or points takes it from here: trends' percentile maths,
 * their box plots and a heatmap's median viewport height
 * (`weightedPercentileSql`), and a funnel's medians (`weightedQuantile`).
 *
 * Web analytics' time on page does not: its rows are copied as many times
 * as they are weighted (`copiesOf` in `common.ts`) and take each engine's
 * own percentile, approximate in R2 SQL, as its unweighted rows always have.
 */

/**
 * A quantile of the column `value` over rows each standing for `weight` of
 * it, within `partition` (none for all of them): the `n` values sorted, the
 * one at `fraction × (n − 1)` from the first, in doubles as `quantile_cont`
 * takes it, and between two, as far between them as that falls. Rows are
 * ranked by the weights before them in `value`'s order, a running sum, which
 * Basin SQL's windows take; each covers the ranks from its running weight
 * less its own to its running weight, so the value at a rank is the row's
 * whose weights span it, and tied values, whichever row it is, the same. A
 * null weighs nothing, and a partition of none of any is null.
 *
 * `columns`, the ranks, `<name>_upto` and the partition's whole weight
 * `<name>_all`, for a stage of their own over the rows; then `at` a
 * fraction, the quantile, from the stage after it, by an aggregate: `max`,
 * for a `GROUP BY` over each partition, or `max(…) OVER (…)` over the same
 * rows.
 */
export function weightedQuantile(
	value: string,
	weight: string,
	partition: readonly string[],
	name: string,
): {
	columns: string[];
	at: (fraction: number, aggregate: (expr: string) => string) => string;
} {
	const counted = `CASE WHEN ${value} IS NOT NULL THEN ${weight} ELSE 0 END`;
	const by = partition.length ? `PARTITION BY ${partition.join(", ")} ` : "";
	const columns = [
		`sum(${counted}) OVER (${by}ORDER BY ${value} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS ${name}_upto`,
		`sum(${counted}) OVER (${by.trimEnd()}) AS ${name}_all`,
	];
	return {
		columns,
		at: (fraction, aggregate) => {
			// The place the fraction falls at, `(n − 1) × fraction`, and the value at the rank either side of it.
			const place = `CAST(${name}_all - 1 AS DOUBLE) * CAST(${fraction} AS DOUBLE)`;
			const rank = (round: "floor" | "ceil") =>
				aggregate(
					`CASE WHEN ${value} IS NOT NULL AND ${name}_upto - ${weight} <= ${round}(${place}) AND ${round}(${place}) < ${name}_upto THEN ${value} END`,
				);
			return `${rank("floor")} + ${aggregate(`${place} - floor(${place})`)} * (${rank("ceil")} - ${rank("floor")})`;
		},
	};
}

/**
 * Weighted percentiles of `x`, each value standing for `w` of them, within
 * each `partition` of `rows`, as a query (`weightedQuantile`). `rows` is a
 * FROM item whose columns include the partition's, `x` and `w`; the answer
 * is a row a partition, its columns and each fraction's by its name, and
 * `also`, aggregates of the partition's rows beside them.
 */
export function weightedPercentileSql(
	rows: string,
	partition: readonly string[],
	fractions: ReadonlyArray<readonly [string, number]>,
	also: readonly string[] = [],
): string {
	const ranks = weightedQuantile("x", "w", partition, "x");
	const values = fractions.map(
		([name, fraction]) => `${ranks.at(fraction, (expr) => `max(${expr})`)} AS ${name}`,
	);
	return `SELECT ${[...partition, ...values, ...also].join(", ")}
FROM (
    SELECT q.*, ${ranks.columns.join(", ")}
    FROM ${rows} q
) r${partition.length ? `\nGROUP BY ${partition.join(", ")}` : ""}`;
}
