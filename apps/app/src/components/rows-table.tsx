import { Table } from "@cloudflare/kumo/components/table";

/** The column types a number is: set to the right. */
const NUMERIC = new Set(["integer", "float", "decimal"]);

/**
 * A query's rows under its columns, in the monospace face: numbers to the
 * right, each cell cut short with its whole value on hover, the table
 * scrolling within its height under its columns' names.
 */
export function RowsTable({
	columns,
	types,
	rows,
	short = false,
}: {
	columns: readonly string[];
	types: readonly string[];
	/** Each row's cells as text, in the columns' order. */
	rows: readonly (readonly string[])[];
	/** On a dashboard's tile: a shorter scroll. */
	short?: boolean;
}) {
	const right = (i: number) => NUMERIC.has(types[i] ?? "");
	return (
		<div className={short ? "max-h-80 overflow-auto" : "max-h-144 overflow-auto"}>
			<Table>
				<Table.Header sticky>
					<Table.Row>
						{columns.map((column, i) => (
							// Columns may share a name.
							// oxlint-disable-next-line react/no-array-index-key
							<Table.Head key={i}>
								<span className={`block font-mono text-xs ${right(i) ? "text-end" : ""}`}>
									{column}
								</span>
							</Table.Head>
						))}
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{rows.map((row, r) => (
						// Rows have no key of their own.
						// oxlint-disable-next-line react/no-array-index-key
						<Table.Row key={r}>
							{row.map((text, i) => (
								<Table.Cell
									// oxlint-disable-next-line react/no-array-index-key
									key={i}
									className={`max-w-xs truncate font-mono text-xs ${right(i) ? "text-end tabular-nums" : ""}`}
									title={text}
								>
									{text}
								</Table.Cell>
							))}
						</Table.Row>
					))}
				</Table.Body>
			</Table>
		</div>
	);
}
