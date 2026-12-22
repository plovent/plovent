/**
 * Search Console's rows as a table (API.md §5.72): each query, page,
 * country or device with its clicks, impressions, CTR and average position,
 * weighted by impressions, and how its clicks and position moved against the
 * days before. A query's and a page's rows open what's behind them: the
 * pages a query led to, the queries that led to a page. Pages may carry
 * their Google organic sessions and the conversions credited to them. AI
 * Overviews' rows, by page or by day, have no position to show. The first
 * 25, and more as asked.
 */

import { Table } from "@cloudflare/kumo/components/table";
import { Text } from "@plovent/ui";

import { Breaks } from "../../components/bits.tsx";
import { Capped } from "../../components/list-tools.tsx";
import { CellButton, Moved, ScrollX } from "../../components/table-parts.tsx";
import { formatCount } from "../../lib/format.ts";
import { formatCredit } from "../attribution/question.ts";
import {
	formatChange,
	formatCtr,
	formatMove,
	formatPosition,
	type Landings,
	percentChange,
	positionMove,
	rowLabel,
	type SearchRow,
	type SearchTab,
} from "./search.ts";

const HEADS: Record<SearchTab | "date", string> = {
	query: "Query",
	page: "Page",
	country: "Country",
	device: "Device",
	ai: "Page",
	date: "Day",
};

export function PerformanceTable({
	tab,
	rows,
	compared,
	positioned = true,
	onOpen,
	landings,
}: {
	tab: SearchTab | "date";
	rows: readonly SearchRow[];
	/** Whether the days before were read: their moves shown. */
	compared: boolean;
	/** Whether the rows have a position: AI Overviews' have none. */
	positioned?: boolean;
	/** Opens a row's own breakdown, where it has one. */
	onOpen?: (row: SearchRow) => void;
	/** A page's organic sessions and credited conversions of a goal: dashes until they answer. */
	landings?: { goal: string; byPage: Landings | null; model: string | null };
}) {
	const dash = <Text tone="muted">–</Text>;
	return (
		<Capped rows={rows} first={25}>
			{(shown) => (
				<ScrollX>
					<Table>
						<Table.Header>
							<Table.Row>
								<Table.Head>{HEADS[tab]}</Table.Head>
								<Table.Head className="text-end">Clicks</Table.Head>
								{compared && (
									<Table.Head
										className="text-end max-md:hidden"
										title="Clicks against the days before"
									>
										Change
									</Table.Head>
								)}
								<Table.Head className="text-end max-sm:hidden">Impressions</Table.Head>
								<Table.Head className="text-end" title="Clicks over impressions">
									CTR
								</Table.Head>
								{positioned && (
									<Table.Head
										className="whitespace-nowrap text-end"
										title="Average position on Google's results, weighted by impressions"
									>
										Position
									</Table.Head>
								)}
								{compared && positioned && (
									<Table.Head
										className="text-end max-md:hidden"
										title="Places moved against the days before: ▲ up the page"
									>
										Moved
									</Table.Head>
								)}
								{landings && (
									<>
										<Table.Head
											className="whitespace-nowrap text-end"
											title="Visits from Google's search results that landed on the page"
										>
											Organic sessions
										</Table.Head>
										<Table.Head
											className="whitespace-nowrap text-end"
											title={`Conversions of ${landings.goal} credited to those visits${landings.model ? `, ${landings.model}` : ""}`}
										>
											Conversions
										</Table.Head>
									</>
								)}
							</Table.Row>
						</Table.Header>
						<Table.Body>
							{shown.map((row) => {
								const label = rowLabel(tab, row.key);
								const change = row.previous ? percentChange(row.clicks, row.previous.clicks) : null;
								const move = formatMove(
									row.previous ? positionMove(row.position, row.previous.position) : null,
								);
								return (
									<Table.Row key={row.key ?? ""}>
										<Table.Cell className="min-w-40 max-w-0 w-1/2">
											{onOpen && row.key !== null ? (
												<CellButton
													onClick={() => onOpen(row)}
													title={
														tab === "query" ? "The pages it led to" : "The queries that led to it"
													}
												>
													<Breaks>{label}</Breaks>
												</CellButton>
											) : (
												<Breaks>{label}</Breaks>
											)}
										</Table.Cell>
										<Table.Cell className="text-end tabular-nums">
											{formatCount(row.clicks)}
										</Table.Cell>
										{compared && (
											<Table.Cell className="text-end tabular-nums max-md:hidden">
												<Moved better={change === null || change === 0 ? null : change > 0}>
													{formatChange(change)}
												</Moved>
											</Table.Cell>
										)}
										<Table.Cell className="text-end tabular-nums max-sm:hidden">
											{formatCount(row.impressions)}
										</Table.Cell>
										<Table.Cell className="text-end tabular-nums">{formatCtr(row.ctr)}</Table.Cell>
										{positioned && (
											<Table.Cell className="text-end tabular-nums">
												{formatPosition(row.position)}
											</Table.Cell>
										)}
										{compared && positioned && (
											<Table.Cell className="text-end tabular-nums max-md:hidden">
												<Moved better={move.better}>{move.text}</Moved>
											</Table.Cell>
										)}
										{landings && (
											<>
												<Table.Cell className="text-end tabular-nums">
													{landings.byPage && row.key !== null
														? formatCount(landings.byPage.get(row.key)?.sessions ?? 0)
														: dash}
												</Table.Cell>
												<Table.Cell className="text-end tabular-nums">
													{landings.byPage && row.key !== null
														? formatCredit(landings.byPage.get(row.key)?.conversions ?? 0)
														: dash}
												</Table.Cell>
											</>
										)}
									</Table.Row>
								);
							})}
						</Table.Body>
					</Table>
				</ScrollX>
			)}
		</Capped>
	);
}

/** Said under a breakdown: why it adds up to less than the totals. */
export function Withheld({ children }: { children: string }) {
	return (
		<Text variant="small" tone="muted" wrap="pretty">
			{children}
		</Text>
	);
}
