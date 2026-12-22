/**
 * Trends, PostHog's commonest insight (API.md §5.3): one or more series,
 * each an event, or every event, counted by a math (events, unique users,
 * the weekly or monthly active, the sum or average of a property, …),
 * broken down by a property, against the period before, as lines, bars or
 * numbers. Every setting lives in the URL, so a trend is a link, and saved
 * it is an insight.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Select } from "@cloudflare/kumo/components/select";
import { Switch } from "@cloudflare/kumo/components/switch";
import { PlusIcon, XIcon } from "@phosphor-icons/react";
import { Row, Stack } from "@plovent/ui";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { Card } from "../../components/cards.tsx";
import { ExportMenu } from "../../components/export-menu.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { PropertyPicker } from "../../components/property-picker.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { SeriesLetter } from "../../components/series-chart.tsx";
import { Slot } from "../../components/slot.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { eventLabel } from "../../lib/events.ts";
import { answer, eventNames } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { trendTable } from "./tables.ts";
import { Saved, SaveInsight, useSavedTitle } from "./save.tsx";
import {
	askable,
	type BreakdownSearch,
	DEFAULT_SERIES,
	type Display,
	DISPLAYS,
	INTERVALS,
	type Math,
	MATHS,
	MOST_SERIES,
	needsProperty,
	type SeriesSearch,
	seriesName,
	type TrendQuestion,
	type TrendSearch,
	trendName,
	trendQuestion,
} from "./trend.ts";
import { TrendView } from "./trend-view.tsx";

const route = getRouteApi("/trends");

/** The picker's choice for every event: a series of null. */
const ALL_EVENTS = "All events";

const UP = { href: "/insights", label: "Insights" };

export function Trends() {
	const search = route.useSearch();
	const navigate = route.useNavigate();
	const { from, interval, stale } = useRange();
	const set = (change: Partial<TrendSearch>) => {
		void navigate({ search: (previous) => ({ ...previous, ...change }) });
	};
	const series = search.series ?? DEFAULT_SERIES;
	const question = trendQuestion(search, from, interval);
	const title = useSavedTitle(search.insight, "Trends");
	const display = search.display ?? "line";
	return (
		<>
			<PageHeader
				title={title}
				up={UP}
				description="How often things happen, and to how many people, over time."
			>
				<RangeChoice />
				<SaveInsight
					insight={search.insight}
					question={question}
					chart={DISPLAYS[display].chart}
					derivedName={trendName(search)}
					disabled={!askable(series)}
					onSaved={(insight) => set({ insight })}
				/>
			</PageHeader>
			<PageBody>
				<Saved />
				<Card title="Series" wide>
					<Asked fallback={<Placeholder height="kpi" />}>
						<SeriesChoice series={series} onChange={(next) => set({ series: next })} />
					</Asked>
				</Card>
				<Card
					title={trendName(search, eventLabel)}
					wide
					stale={stale}
					aside={
						<Row gap="s" alignItems="center" flexWrap>
							<BreakdownChoice
								breakdown={search.breakdown}
								onChange={(breakdown) => set({ breakdown })}
							/>
							<Switch
								label="Compare"
								checked={Boolean(search.compare)}
								onCheckedChange={(compare) => set({ compare: compare || undefined })}
							/>
							{display !== "number" && (
								<Select
									aria-label="Interval"
									size="sm"
									value={search.interval ?? interval}
									onValueChange={(next) => {
										if (typeof next === "string")
											set({ interval: next === interval ? undefined : (next as typeof interval) });
									}}
									items={INTERVALS.map((one) => ({ value: one, label: `By ${one}` }))}
								>
									{INTERVALS.map((one) => (
										<Select.Option key={one} value={one}>
											By {one}
										</Select.Option>
									))}
								</Select>
							)}
							<Segmented
								label="Display"
								value={display}
								options={Object.entries(DISPLAYS).map(([value, one]) => ({
									value,
									label: one.label,
								}))}
								onChange={(next) =>
									set({ display: next === "line" ? undefined : (next as Display) })
								}
							/>
							<TakeAway
								question={question}
								names={series.map((one) => seriesName(one))}
								title={trendName(search)}
								asked={askable(series)}
							/>
						</Row>
					}
				>
					{askable(series) ? (
						<Asked fallback={<Placeholder height="chart" />}>
							<Answered
								question={question}
								display={display}
								names={series.map((one) => seriesName(one, eventLabel))}
							/>
						</Asked>
					) : (
						<Nothing
							title="Pick a property"
							description="A sum, an average or a percentile is of a property's values: pick which."
						/>
					)}
				</Card>
			</PageBody>
		</>
	);
}

function Answered({
	question,
	display,
	names,
}: {
	question: TrendQuestion;
	display: Display;
	names: readonly string[];
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(answer(project.id, question));
	return <TrendView data={data} display={display} names={names} question={question} />;
}

/** The answer to take away, once the chart has it: this asks nothing of its own. */
function TakeAway({
	question,
	names,
	title,
	asked,
}: {
	question: TrendQuestion;
	names: readonly string[];
	title: string;
	asked: boolean;
}) {
	const project = useProject();
	const { data } = useQuery({ ...answer(project.id, question), enabled: false });
	return <ExportMenu title={title} table={asked ? trendTable(data?.results, names) : null} />;
}

/** Each series: its event, its math and, for a property's math, the property; and one more to add. */
function SeriesChoice({
	series,
	onChange,
}: {
	series: readonly SeriesSearch[];
	onChange: (series: SeriesSearch[] | undefined) => void;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(eventNames(project.id));
	const events = [ALL_EVENTS, ...data.map((event) => event.name)];
	const change = (at: number, next: Partial<SeriesSearch>) =>
		onChange(series.map((one, i) => (i === at ? { ...one, ...next } : one)));
	return (
		<Stack as="ol" gap="s">
			{series.map((one, i) => {
				const letter = String.fromCharCode(65 + i);
				return (
					// A series is its place: the same event may be counted twice, by two maths.
					// oxlint-disable-next-line react/no-array-index-key
					<Row as="li" key={i} gap="xs" alignItems="center" flexWrap>
						<SeriesLetter line={i} />
						<Slot>
							<EventPicker
								events={events}
								value={one.event ?? ALL_EVENTS}
								label={`Series ${letter}'s event`}
								onChange={(event) => change(i, { event: event === ALL_EVENTS ? null : event })}
							/>
						</Slot>
						<Select
							aria-label={`Series ${letter}'s math`}
							size="sm"
							value={one.math}
							onValueChange={(next) => {
								if (typeof next !== "string" || !(next in MATHS)) return;
								const math = next as Math;
								change(i, needsProperty(math) ? { math } : { math, property: undefined });
							}}
							items={Object.entries(MATHS).map(([value, label]) => ({ value, label }))}
						>
							{Object.entries(MATHS).map(([value, label]) => (
								<Select.Option key={value} value={value}>
									{label}
								</Select.Option>
							))}
						</Select>
						{needsProperty(one.math) && (
							<Slot>
								<PropertyPicker
									project={project.id}
									type="event"
									numeric
									value={one.property ?? null}
									label={`Series ${letter}'s property`}
									onChange={(property) => change(i, { property })}
									onClear={() => change(i, { property: undefined })}
								/>
							</Slot>
						)}
						{series.length > 1 && (
							<Button
								size="sm"
								variant="ghost"
								shape="square"
								icon={<XIcon />}
								aria-label={`Take out series ${letter}`}
								onClick={() => onChange(series.filter((_, j) => j !== i))}
							/>
						)}
					</Row>
				);
			})}
			{series.length < MOST_SERIES && (
				<Row as="li">
					<Button
						size="sm"
						variant="secondary"
						icon={<PlusIcon />}
						onClick={() => onChange([...series, { event: "$pageview", math: "total" }])}
					>
						Add a series
					</Button>
				</Row>
			)}
		</Stack>
	);
}

/** By an event's property, or a person's, or by nothing. */
function BreakdownChoice({
	breakdown,
	onChange,
}: {
	breakdown: BreakdownSearch | undefined;
	onChange: (breakdown: BreakdownSearch | undefined) => void;
}) {
	const project = useProject();
	// Whose property is being picked, before one is.
	const [picking, setPicking] = useState<"event" | "person">("event");
	const type = breakdown?.type ?? picking;
	return (
		<Row gap="xs" alignItems="center" flexWrap>
			<Select
				aria-label="Break down by whose property"
				size="sm"
				value={type}
				onValueChange={(next) => {
					if (next !== "event" && next !== "person") return;
					setPicking(next);
					// Another's property of the same name is seldom the same thing: pick it again.
					if (breakdown && breakdown.type !== next) onChange(undefined);
				}}
				items={[
					{ value: "event", label: "By event property" },
					{ value: "person", label: "By person property" },
				]}
			>
				<Select.Option value="event">By event property</Select.Option>
				<Select.Option value="person">By person property</Select.Option>
			</Select>
			<Slot narrow>
				<PropertyPicker
					project={project.id}
					type={type}
					value={breakdown?.property ?? null}
					label="Breakdown property"
					placeholder="Any property"
					onChange={(property) => onChange({ type, property })}
					onClear={() => onChange(undefined)}
				/>
			</Slot>
		</Row>
	);
}
