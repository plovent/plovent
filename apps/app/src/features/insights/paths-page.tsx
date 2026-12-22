/**
 * Paths (API.md §5.11, PostHog's Journeys): the routes people take through
 * pages, screens or events picked, step by step, from where they start or
 * to where they end, if one is named. Every setting lives in the URL, so it
 * is a link, and saved it is an insight.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Row, Stack } from "@plovent/ui";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { Card } from "../../components/cards.tsx";
import { ExportMenu } from "../../components/export-menu.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { Slot } from "../../components/slot.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { eventLabel } from "../../lib/events.ts";
import { answer, eventNames } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import {
	askable,
	DEFAULT_ROWS,
	DEFAULT_STEPS,
	MOST_EVENTS,
	type PathsQuestion,
	type PathsSearch,
	pathsName,
	pathsQuestion,
	ROW_COUNTS,
	type Source,
	SOURCES,
	STEP_COUNTS,
} from "./paths.ts";
import { PathsView } from "./paths-view.tsx";
import { pathsTable } from "./tables.ts";
import { Saved, SaveInsight, useSavedTitle } from "./save.tsx";

const route = getRouteApi("/paths");

const UP = { href: "/insights", label: "Insights" };

type Anchor = "anywhere" | "start" | "end";

export function Paths() {
	const search = route.useSearch();
	const navigate = route.useNavigate();
	const { from, stale } = useRange();
	const set = (change: Partial<PathsSearch>) => {
		void navigate({ search: (previous) => ({ ...previous, ...change }) });
	};
	const question = pathsQuestion(search, from);
	const title = useSavedTitle(search.insight, "Paths");
	const source = search.source ?? "pages";
	return (
		<>
			<PageHeader title={title} up={UP} description="The routes people take, step by step.">
				<RangeChoice />
				<SaveInsight
					insight={search.insight}
					question={question}
					derivedName={pathsName(search)}
					disabled={!askable(search)}
					onSaved={(insight) => set({ insight })}
				/>
			</PageHeader>
			<PageBody>
				<Saved />
				<Card
					title="Steps"
					wide
					aside={
						<Segmented
							label="What a step is"
							value={source}
							options={Object.entries(SOURCES).map(([value, one]) => ({
								value,
								label: one.label,
							}))}
							onChange={(next) =>
								set({
									source: next === "pages" ? undefined : (next as Source),
									start: undefined,
									end: undefined,
								})
							}
						/>
					}
				>
					<Asked fallback={<Placeholder height="kpi" />}>
						<Choice search={search} onChange={set} />
					</Asked>
				</Card>
				<Card
					title={pathsName(search, eventLabel)}
					wide
					stale={stale}
					aside={
						<Row gap="xs" alignItems="center">
							{(search.start !== undefined || search.end !== undefined) && (
								<Button
									size="sm"
									variant="ghost"
									onClick={() => set({ start: undefined, end: undefined })}
								>
									All paths
								</Button>
							)}
							<TakeAway question={question} title={pathsName(search)} asked={askable(search)} />
						</Row>
					}
				>
					{askable(search) ? (
						<Asked fallback={<Placeholder height="chart" />}>
							<Answered question={question} onStart={(start) => set({ start, end: undefined })} />
						</Asked>
					) : (
						<Nothing
							title="Pick the events"
							description="Pick the events whose order you want to see: a sign-up, a purchase, say."
						/>
					)}
				</Card>
			</PageBody>
		</>
	);
}

/** The answer to take away, once the steps have it: this asks nothing of its own. */
function TakeAway({
	question,
	title,
	asked,
}: {
	question: PathsQuestion;
	title: string;
	asked: boolean;
}) {
	const project = useProject();
	const { data } = useQuery({ ...answer(project.id, question), enabled: false });
	return <ExportMenu title={title} table={asked ? pathsTable(data?.results) : null} />;
}

function Answered({
	question,
	onStart,
}: {
	question: PathsQuestion;
	/** Asks for the paths from a place picked in them. */
	onStart: (start: string) => void;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(answer(project.id, question));
	return <PathsView data={data} onStart={onStart} />;
}

/** The events, where steps are events; where paths start or end; how many steps and places. */
function Choice({
	search,
	onChange,
}: {
	search: PathsSearch;
	onChange: (change: Partial<PathsSearch>) => void;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(eventNames(project.id));
	const names = data.map((event) => event.name);
	const source = search.source ?? "pages";
	const events = search.events ?? [];
	const anchor: Anchor =
		search.start !== undefined ? "start" : search.end !== undefined ? "end" : "anywhere";
	const anchored = search.start ?? search.end ?? "";
	const [draft, setDraft] = useState<string | null>(null);
	const anchorTo = (at: Anchor, value: string) =>
		onChange(
			at === "anywhere"
				? { start: undefined, end: undefined }
				: at === "start"
					? { start: value, end: undefined }
					: { start: undefined, end: value },
		);
	return (
		<Stack gap="s">
			{source === "events" && (
				<Row gap="xs" alignItems="center" flexWrap>
					{events.map((event, i) => (
						// oxlint-disable-next-line react/no-array-index-key
						<Slot key={i} narrow>
							<EventPicker
								events={names}
								value={event}
								label={`Event ${i + 1}`}
								onChange={(next) =>
									onChange({ events: events.map((one, j) => (j === i ? next : one)) })
								}
								onClear={() => {
									const rest = events.filter((_, j) => j !== i);
									onChange({
										events: rest.length ? rest : undefined,
										start: undefined,
										end: undefined,
									});
								}}
							/>
						</Slot>
					))}
					{events.length < MOST_EVENTS && (
						<Slot narrow>
							<EventPicker
								events={names.filter((name) => !events.includes(name))}
								value={null}
								label="Another event"
								placeholder={events.length ? "And…" : "Pick an event"}
								onChange={(next) => onChange({ events: [...events, next] })}
							/>
						</Slot>
					)}
				</Row>
			)}
			<Row gap="xs" alignItems="center" flexWrap>
				<Select
					aria-label="Where paths are anchored"
					size="sm"
					value={anchor}
					onValueChange={(next) => {
						if (next === "anywhere" || next === "start" || next === "end")
							anchorTo(next, anchored || (source === "events" ? (events[0] ?? "") : "/"));
					}}
					items={[
						{ value: "anywhere", label: "From anywhere" },
						{ value: "start", label: "Starting at" },
						{ value: "end", label: "Ending at" },
					]}
				>
					<Select.Option value="anywhere">From anywhere</Select.Option>
					<Select.Option value="start">Starting at</Select.Option>
					<Select.Option value="end">Ending at</Select.Option>
				</Select>
				{anchor !== "anywhere" &&
					(source === "events" ? (
						<Slot narrow>
							<EventPicker
								events={events}
								value={anchored || null}
								label="The anchor event"
								onChange={(next) => anchorTo(anchor, next)}
							/>
						</Slot>
					) : (
						<Input
							aria-label={
								source === "pages"
									? "A page's path, taken on Enter"
									: "A screen's name, taken on Enter"
							}
							placeholder={source === "pages" ? "/pricing" : "Home"}
							size="sm"
							className="w-56"
							value={draft ?? anchored}
							onChange={(event) => setDraft(event.target.value)}
							onBlur={() => {
								if (draft !== null) anchorTo(anchor, draft.trim());
								setDraft(null);
							}}
							onKeyDown={(event) => {
								if (event.key !== "Enter" || draft === null) return;
								anchorTo(anchor, draft.trim());
								setDraft(null);
							}}
						/>
					))}
				<Select
					aria-label="Steps"
					size="sm"
					value={String(search.steps ?? DEFAULT_STEPS)}
					onValueChange={(next) => {
						const steps = Number(next) as (typeof STEP_COUNTS)[number];
						if (STEP_COUNTS.includes(steps))
							onChange({ steps: steps === DEFAULT_STEPS ? undefined : steps });
					}}
					items={STEP_COUNTS.map((count) => ({ value: String(count), label: `${count} steps` }))}
				>
					{STEP_COUNTS.map((count) => (
						<Select.Option key={count} value={String(count)}>
							{count} steps
						</Select.Option>
					))}
				</Select>
				<Select
					aria-label="Places a step"
					size="sm"
					value={String(search.rows ?? DEFAULT_ROWS)}
					onValueChange={(next) => {
						const rows = Number(next) as (typeof ROW_COUNTS)[number];
						if (ROW_COUNTS.includes(rows))
							onChange({ rows: rows === DEFAULT_ROWS ? undefined : rows });
					}}
					items={ROW_COUNTS.map((count) => ({
						value: String(count),
						label: `${count} a step`,
					}))}
				>
					{ROW_COUNTS.map((count) => (
						<Select.Option key={count} value={String(count)}>
							{count} a step
						</Select.Option>
					))}
				</Select>
			</Row>
		</Stack>
	);
}
