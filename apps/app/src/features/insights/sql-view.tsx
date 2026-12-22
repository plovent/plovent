/**
 * SQL's answer (API.md §6): its rows under its columns; what it read and
 * cost; and, where it stopped part way, why, above the rows it sent first.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Stack, Text } from "@plovent/ui";

import { RowsTable } from "../../components/rows-table.tsx";
import { Nothing } from "../../components/states.tsx";
import type { SqlAnswered } from "../../lib/api.ts";
import { formatBytes, formatCount } from "../../lib/format.ts";
import { cellText, formatCost } from "./sql.ts";

export function SqlView({
	data,
	compact = false,
}: {
	/** The answer, and how long it took where the page timed it. */
	data: SqlAnswered & { took_ms?: number };
	compact?: boolean;
}) {
	const results = data.results;
	const rows = results?.rows ?? [];
	return (
		<Stack gap="s">
			{data.error && (
				<Banner
					variant="error"
					title="Stopped part way"
					description={`${data.error.detail} The rows below are those sent before it stopped.`}
				/>
			)}
			{!results || rows.length === 0 ? (
				<Nothing title="No rows" description="The query ran and matched nothing." />
			) : (
				<RowsTable
					columns={results.columns}
					types={results.types}
					rows={rows.map((row) => row.map(cellText))}
					short={compact}
				/>
			)}
			<Text variant="small" tone="muted">
				{readOf(data)}
			</Text>
		</Stack>
	);
}

/** How many rows, and what the query read and cost, as the answer's meta says. */
function readOf(data: SqlAnswered & { took_ms?: number }) {
	const rows = data.results?.rows.length ?? 0;
	const meta = data.meta;
	return [
		`${formatCount(rows)} ${rows === 1 ? "row" : "rows"}${data.results?.has_more ? ", and more past them" : ""}`,
		data.took_ms === undefined ? null : `${(data.took_ms / 1000).toFixed(1)} s`,
		meta?.scanned_bytes === undefined ? null : `${formatBytes(meta.scanned_bytes)} read`,
		meta?.estimate === undefined ? null : `about ${formatCost(meta.estimate.cost_usd)}`,
		meta?.cached ? "cached" : null,
	]
		.filter(Boolean)
		.join(" · ");
}
