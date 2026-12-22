import { Table } from "@cloudflare/kumo/components/table";

import { Swatch } from "./series-chart.tsx";

export interface SeriesRow {
	key: string;
	label: string;
	total: string;
	/** The period before's total, and the change from it, where it was asked. */
	before?: string;
	change?: string;
}

/** Every line of a chart, in its colour, with its total and, where asked, the period before's. */
export function SeriesTable({ rows, compared }: { rows: readonly SeriesRow[]; compared: boolean }) {
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Series</Table.Head>
					<Table.Head>
						<span className="block text-end">Total</span>
					</Table.Head>
					{compared && (
						<Table.Head>
							<span className="block text-end">Before</span>
						</Table.Head>
					)}
					{compared && (
						<Table.Head>
							<span className="block text-end">Change</span>
						</Table.Head>
					)}
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{rows.map((row, i) => (
					<Table.Row key={row.key}>
						<Table.Cell className="max-w-0 w-1/2">
							<span className="flex min-w-0 items-center gap-2">
								<Swatch line={i} />
								<span className="line-clamp-2 wrap-anywhere">{row.label}</span>
							</span>
						</Table.Cell>
						<Table.Cell className="text-end tabular-nums">{row.total}</Table.Cell>
						{compared && (
							<Table.Cell className="text-end tabular-nums">
								<span className="text-kumo-subtle">{row.before ?? "–"}</span>
							</Table.Cell>
						)}
						{compared && (
							<Table.Cell className="text-end tabular-nums">{row.change ?? "–"}</Table.Cell>
						)}
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}
