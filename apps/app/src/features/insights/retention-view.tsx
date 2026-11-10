/**
 * Retention's answer drawn (API.md §5.5): the curve of how many come back
 * period by period, every cohort weighed by its size, and the cohorts'
 * triangle, each cell the share of its cohort back that period, shaded by it.
 */

import { Stack } from "@plovent/ui";

import { RetentionTable } from "../../components/retention-table.tsx";
import { SeriesChart } from "../../components/series-chart.tsx";
import { Nothing } from "../../components/states.tsx";
import type { AnswerTo } from "../../lib/api.ts";
import { formatPercent, formatPeriodTitle, type Interval } from "../../lib/format.ts";
import { curveOf, type RetentionQuestion } from "./retention.ts";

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
	const cohorts = data.results?.cohorts ?? [];
	if (!cohorts.some((cohort) => cohort.persons > 0)) {
		return (
			<Nothing
				title="No one to follow"
				description="No one did the first event in these periods. Pick another event, or more periods."
			/>
		);
	}
	const curve = curveOf(cohorts);
	const columns = curve.map((_, k) => `${NAMES[interval]} ${k}`);
	const timeZone = data.meta.timezone;
	return (
		<Stack gap="m">
			<SeriesChart
				label={`The share of people back each ${interval} after their first`}
				labels={columns}
				series={[{ name: "Back", values: curve }]}
				format={(n) => formatPercent(n)}
			/>
			{!compact && (
				<RetentionTable
					columns={columns}
					rows={cohorts.map((cohort) => ({
						key: `${cohort.period}:${JSON.stringify(cohort.breakdown ?? null)}`,
						label: formatPeriodTitle(cohort.period, interval, timeZone),
						persons: cohort.persons,
						retained: cohort.retained,
					}))}
				/>
			)}
		</Stack>
	);
}
