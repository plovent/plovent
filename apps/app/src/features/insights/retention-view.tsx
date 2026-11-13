/**
 * Retention's answer drawn (API.md §5.5): the curve of how many come back
 * period by period, every cohort weighed by its size, and the cohorts'
 * triangle, each cell the share of its cohort back that period, shaded by it.
 * With a breakdown, each value its own curve and its own cohorts, named by it.
 */

import { Stack } from "@plovent/ui";

import { RetentionTable } from "../../components/retention-table.tsx";
import { SeriesChart } from "../../components/series-chart.tsx";
import { Nothing } from "../../components/states.tsx";
import type { AnswerTo } from "../../lib/api.ts";
import { formatPercent, formatPeriodTitle, type Interval } from "../../lib/format.ts";
import { curveOf, fromFirst, type RetentionQuestion, retentionLines } from "./retention.ts";

const NAMES: Record<Interval, string> = { hour: "Hour", day: "Day", week: "Week", month: "Month" };

export function RetentionView({
	data,
	interval,
	compact = false,
}: {
	data: AnswerTo<RetentionQuestion>;
	interval: Interval;
	/** On a dashboard's tile: the curve alone. */
	compact?: boolean;
}) {
	const cohorts = fromFirst(data.results?.cohorts ?? []);
	if (!cohorts.length) {
		return (
			<Nothing
				title="No one to follow"
				description="No one did the first event in these periods. Pick another event, or more periods."
			/>
		);
	}
	// Each breakdown value a retention of its own: one line, unnamed, without a breakdown.
	const lines = retentionLines(cohorts);
	const curves = lines.map((line) => ({
		name: line.label ?? "Back",
		values: curveOf(line.cohorts),
	}));
	const longest = Math.max(0, ...curves.map((curve) => curve.values.length));
	const columns = Array.from({ length: longest }, (_, k) => `${NAMES[interval]} ${k}`);
	const timeZone = data.meta.timezone;
	return (
		<Stack gap="m">
			<SeriesChart
				label={`The share of people back each ${interval} after their first`}
				labels={columns}
				series={curves}
				format={(n) => formatPercent(n)}
			/>
			{!compact && (
				<RetentionTable
					columns={columns}
					rows={lines.flatMap((line) =>
						line.cohorts.map((cohort) => {
							const period = formatPeriodTitle(cohort.period, interval, timeZone);
							return {
								key: `${cohort.period}:${line.key}`,
								label: line.label === null ? period : `${period} · ${line.label}`,
								persons: cohort.persons,
								retained: cohort.retained,
							};
						}),
					)}
				/>
			)}
		</Stack>
	);
}
