/**
 * A trend's answer drawn (API.md §5.3): its lines over the periods, as bars
 * stacked by period, or each line's total as a number; and under a chart,
 * every line's total, against the period before's where it was asked. One
 * line alone is the line chart's, with the project's annotations marked. On
 * the trends page, a point opens the people behind it and their recordings.
 */

import { Stack } from "@plovent/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { ActorList } from "../../components/actors.tsx";
import { Kpi, KpiRow } from "../../components/cards.tsx";
import { LineChart } from "../../components/line-chart.tsx";
import { Panel } from "../../components/panel.tsx";
import { SeriesChart } from "../../components/series-chart.tsx";
import { SeriesTable } from "../../components/series-table.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import type { AnswerTo } from "../../lib/api.ts";
import {
	formatCount,
	formatPeriod,
	formatPeriodTitle,
	type Interval,
	notesOn,
} from "../../lib/format.ts";
import { eventLabel } from "../../lib/events.ts";
import { notes } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { changeOf, type Display, linesOf, type TrendLine, type TrendQuestion } from "./trend.ts";

const decimal = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });

/** A figure: a count whole, compact when large; a property's math to two places. */
export const formatValue = (n: number) =>
	Number.isInteger(n) ? formatCount(n) : decimal.format(n);

/** A point opened: whose line, which period, and its figure. */
interface Opened {
	line: TrendLine;
	period: string;
	value: number;
}

const NO_NAMES: readonly string[] = [];

export function TrendView({
	data,
	display,
	names = NO_NAMES,
	compact = false,
	question,
}: {
	data: AnswerTo<TrendQuestion>;
	display: Display;
	/** Each series' name, by its place; the answer's label otherwise. */
	names?: readonly string[];
	/** On a dashboard's tile: the chart, and no table of every line. */
	compact?: boolean;
	/** The question asked, where a point of the chart opens the people behind it (§5.15). */
	question?: TrendQuestion;
}) {
	const [opened, setOpened] = useState<Opened | null>(null);
	const results = data.results;
	// A saved trend's lines are named by the answer: the event as sent, said by its label.
	const lines = linesOf(results, names).map((line) => ({ ...line, label: eventLabel(line.label) }));
	const interval = intervalOf(results?.periods ?? []);
	if (!results || lines.every((line) => line.total === 0)) {
		return (
			<Nothing
				title="Nothing counted"
				description="No events matched in this range. Pick another event or a longer range."
			/>
		);
	}
	const compared = lines.some((line) => line.previousTotal !== undefined);
	if (display === "number" || results.periods.length === 0) {
		return (
			<KpiRow>
				{lines.slice(0, compact ? 4 : undefined).map((line) => (
					<Kpi
						key={line.key}
						label={line.label}
						value={formatValue(line.total)}
						{...(compared
							? { change: changeOf(line.total, line.previousTotal), against: "the period before" }
							: {})}
					/>
				))}
			</KpiRow>
		);
	}
	const timeZone = data.meta.timezone;
	const { periods } = results;
	return (
		<Stack gap="m">
			<Drawn
				lines={lines}
				periods={periods}
				interval={interval}
				timeZone={timeZone}
				display={display}
				{...(question
					? {
							onPick: (at: number, i: number) => {
								const line = lines[at];
								const period = periods[i];
								if (line && period !== undefined)
									setOpened({ line, period, value: line.values[i] ?? 0 });
							},
						}
					: {})}
			/>
			{!compact && <LineTable lines={lines} compared={compared} />}
			{question && (
				<Panel
					open={opened !== null}
					onOpenChange={(open) => {
						if (!open) setOpened(null);
					}}
					title={
						opened
							? `${formatValue(opened.value)}: ${opened.line.label}, ${formatPeriodTitle(opened.period, interval, timeZone)}`
							: ""
					}
					description="The people behind it, most events counted first, each with the recordings of those events."
				>
					{opened && (
						<Asked fallback={<Placeholder height="list" />}>
							<ActorList
								question={{
									kind: "actors",
									question,
									series: opened.line.series,
									period: opened.period,
									...(opened.line.other
										? { other: true }
										: opened.line.breakdown
											? { breakdown: opened.line.breakdown }
											: {}),
								}}
								words={{
									seen: (actor) =>
										`${formatCount(actor.events)} ${actor.events === 1 ? "event" : "events"} counted, last`,
									watch: "Watch the latest",
									marked: "Counted here",
								}}
							/>
						</Asked>
					)}
				</Panel>
			)}
		</Stack>
	);
}

/** The interval the periods are by, from how far apart the first two are: a day's by default. */
export function intervalOf(periods: readonly string[]): Interval {
	const [first, second] = periods.map((period) => Date.parse(period));
	if (first === undefined || second === undefined) return "day";
	const hours = (second - first) / 3_600_000;
	return hours <= 1 ? "hour" : hours <= 25 ? "day" : hours <= 24 * 8 ? "week" : "month";
}

function Drawn({
	lines,
	periods,
	interval,
	timeZone,
	display,
	onPick,
}: {
	lines: readonly TrendLine[];
	periods: readonly string[];
	interval: Interval;
	timeZone: string;
	display: Display;
	/** A point picked: its line, by place, and its period. */
	onPick?: (line: number, i: number) => void;
}) {
	const pick = onPick ? { pickHint: "Click for the people behind it" } : {};
	const project = useProject();
	const { data: marked = [] } = useQuery(notes(project.id, periods[0] ?? ""));
	const [only] = lines;
	if (lines.length === 1 && only && display === "line") {
		return (
			<LineChart
				label={`${only.label} each ${interval}`}
				periods={periods}
				interval={interval}
				timeZone={timeZone}
				current={only.values}
				previous={only.previous}
				format={formatValue}
				currentName={only.label}
				previousName="The period before"
				notes={notesOn(periods, marked)}
				{...(onPick ? { ...pick, onPick: (i: number) => onPick(0, i) } : {})}
			/>
		);
	}
	return (
		<SeriesChart
			label={`${lines.map((line) => line.label).join(", ")} each ${interval}`}
			labels={periods.map((period) => formatPeriod(period, interval, timeZone))}
			titles={periods.map((period) => formatPeriodTitle(period, interval, timeZone))}
			series={lines.map((line) => ({
				name: line.label,
				values: line.values,
				previous: line.previous,
			}))}
			kind={display === "bar" ? "bar" : "line"}
			format={formatValue}
			{...(onPick ? { ...pick, onPick } : {})}
		/>
	);
}

/** Every line's total, in the chart's colours, against the period before's. */
function LineTable({ lines, compared }: { lines: readonly TrendLine[]; compared: boolean }) {
	return (
		<SeriesTable
			compared={compared}
			rows={lines.map((line) => {
				const change = changeOf(line.total, line.previousTotal);
				return {
					key: line.key,
					label: line.label,
					total: formatValue(line.total),
					...(line.previousTotal === undefined ? {} : { before: formatValue(line.previousTotal) }),
					...(change === null ? {} : { change: `${change > 0 ? "+" : ""}${change}%` }),
				};
			})}
		/>
	);
}
