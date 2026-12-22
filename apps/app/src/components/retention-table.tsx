import { Table } from "@cloudflare/kumo/components/table";
import type { CSSProperties } from "react";

import { formatCount, formatPercent } from "../lib/format.ts";

export interface CohortRow {
	key: string;
	label: string;
	persons: number;
	/** Those back in each period after; none for a period not yet come. */
	retained: readonly (number | undefined)[];
}

/** From this share on, a cell's colour is dark enough to need white text. */
const STRONG = 0.55;

/**
 * Retention's triangle: each cohort, its size, and the share of it back in
 * each period, the cell shaded by that share; a period not yet come blank,
 * never read as churn, as are those of a cohort no one is in. The cohort's
 * name stays put while a narrow screen scrolls the periods. The count behind a share shows on hover.
 */
export function RetentionTable({
	columns,
	rows,
}: {
	/** Each period's heading: "Week 0", "Week 1", … */
	columns: readonly string[];
	rows: readonly CohortRow[];
}) {
	return (
		<div className="overflow-x-auto">
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head sticky="left">Cohort</Table.Head>
						<Table.Head>
							<span className="block text-end">People</span>
						</Table.Head>
						{columns.map((column) => (
							<Table.Head key={column}>
								<span className="block whitespace-nowrap text-end">{column}</span>
							</Table.Head>
						))}
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{rows.map((row) => (
						<Table.Row key={row.key}>
							<Table.Cell sticky="left" className="whitespace-nowrap">
								{row.label}
							</Table.Cell>
							<Table.Cell className="text-end tabular-nums">{formatCount(row.persons)}</Table.Cell>
							{columns.map((column, k) => {
								const retained = row.retained[k];
								if (retained === undefined || row.persons === 0) return <Table.Cell key={column} />;
								const share = retained / row.persons;
								return (
									<Table.Cell key={column}>
										<span
											className="retention-cell block rounded px-2 py-1 text-end tabular-nums"
											style={{ "--share": share } as CSSProperties}
											data-strong={share >= STRONG ? "" : undefined}
											title={`${formatCount(retained)} of ${formatCount(row.persons)}`}
										>
											{formatPercent(share * 100)}
										</span>
									</Table.Cell>
								);
							})}
						</Table.Row>
					))}
				</Table.Body>
			</Table>
		</div>
	);
}
