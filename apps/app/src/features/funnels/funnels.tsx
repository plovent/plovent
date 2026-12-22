/**
 * Funnels: two or more of the project's events, in order, and how many got
 * from each to the next within the conversion window, over the range (API.md
 * §5.4). Who reached a step, or dropped before it, opens beside it (§5.15's
 * `actors`), each with the recording of the very moment the number counts
 * them at (`include_recordings`), and their other recordings in the range.
 * The steps live in the URL, so a funnel is a link, and saved it is an
 * insight, which opens back here to be changed.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { Card, Kpi, KpiRow } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { EventName } from "../../components/event-name.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { ExportMenu } from "../../components/export-menu.tsx";
import { FunnelSteps } from "../../components/funnel-steps.tsx";
import { Panel } from "../../components/panel.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Slot } from "../../components/slot.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { eventLabel } from "../../lib/events.ts";
import { formatCount, formatDuration, formatPercent } from "../../lib/format.ts";
import { answer, eventNames } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { Saved, SaveInsight, useSavedTitle } from "../insights/save.tsx";
import { funnelTable } from "../insights/tables.ts";
import { Actors } from "./actors.tsx";
import {
	DEFAULT_WITHIN,
	figuresOf,
	funnelName,
	funnelQuestion,
	type FunnelQuestion,
	MOST_STEPS,
	type Opened,
	startingPoints,
	WITHIN,
	type Within,
	withinOf,
	withMoved,
	withStep,
} from "./steps.ts";

const route = getRouteApi("/funnels");

const WITHIN_CHOICES = Object.fromEntries(
	Object.entries(WITHIN).map(([key, choice]) => [key, `Within ${choice.label}`]),
);

const UP = { href: "/insights", label: "Insights" };

export function Funnels() {
	const { steps = [], within = DEFAULT_WITHIN, insight } = route.useSearch();
	const navigate = route.useNavigate();
	const { from } = useRange();
	const title = useSavedTitle(insight, "Funnels");
	const setSteps = (next: string[] | undefined) => {
		void navigate({ search: (previous) => ({ ...previous, steps: next }) });
	};
	const setWithin = (next: Within) => {
		void navigate({ search: (previous) => ({ ...previous, within: withinOf(next) }) });
	};
	return (
		<>
			<PageHeader
				title={title}
				up={UP}
				description="How many reach a goal, step by step, and who dropped off where."
			>
				<RangeChoice />
				<SaveInsight
					insight={insight}
					question={funnelQuestion(steps, within, from)}
					chart="FunnelViz"
					derivedName={funnelName(steps)}
					disabled={steps.length < 2}
					onSaved={(saved) => {
						void navigate({ search: (previous) => ({ ...previous, insight: saved }) });
					}}
				/>
			</PageHeader>
			<PageBody>
				<Saved />
				<Card
					title="Steps"
					wide
					aside={
						<Choice
							quiet
							label="Conversion window"
							value={within}
							choices={WITHIN_CHOICES}
							onChange={(next) => setWithin(next as Within)}
						/>
					}
				>
					<Asked fallback={<Placeholder height="kpi" />}>
						<StepsChoice steps={steps} onChange={setSteps} />
					</Asked>
				</Card>
				{steps.length < 2 ? (
					<Card title="Conversion" wide>
						<Nothing
							title={steps.length ? "Add another step" : "Pick the steps"}
							description="Pick two or more events, in the order people do them, ending at the goal you track: a page view, then a sign-up, say."
							action={steps.length === 0 && <StartingPoints onPick={setSteps} />}
						/>
					</Card>
				) : (
					<Funnel steps={steps} within={within} />
				)}
			</PageBody>
		</>
	);
}

/** The steps, each a picker of the project's events, in order, to move or take out, and one more to add. */
function StepsChoice({
	steps,
	onChange,
}: {
	steps: readonly string[];
	onChange: (steps: string[] | undefined) => void;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(eventNames(project.id));
	const events = data.map((event) => event.name);
	const [adding, setAdding] = useState(false);
	return (
		<Stack as="ol" gap="s">
			{steps.map((event, i) => (
				// A step is its place: the same event may be two steps.
				// oxlint-disable-next-line react/no-array-index-key
				<Row as="li" key={i} gap="xs" alignItems="center">
					<Text variant="small" tone="muted" tabular>
						{i + 1}
					</Text>
					<Slot>
						<EventPicker
							events={events}
							value={event}
							label={`Step ${i + 1}`}
							onChange={(next) => onChange(withStep(steps, i, next))}
							onClear={() => onChange(withStep(steps, i, null))}
						/>
					</Slot>
					{steps.length > 1 && (
						<Row gap="2xs">
							<Button
								size="sm"
								variant="ghost"
								shape="square"
								icon={<ArrowUpIcon />}
								aria-label={`Move step ${i + 1} earlier`}
								disabled={i === 0}
								onClick={() => onChange(withMoved(steps, i, -1))}
							/>
							<Button
								size="sm"
								variant="ghost"
								shape="square"
								icon={<ArrowDownIcon />}
								aria-label={`Move step ${i + 1} later`}
								disabled={i === steps.length - 1}
								onClick={() => onChange(withMoved(steps, i, 1))}
							/>
						</Row>
					)}
				</Row>
			))}
			{steps.length < MOST_STEPS && (
				<Row as="li" gap="xs" alignItems="center">
					{adding || steps.length < 2 ? (
						<>
							<Text variant="small" tone="muted" tabular>
								{steps.length + 1}
							</Text>
							<Slot>
								<EventPicker
									// A new picker for each step added, empty again.
									key={steps.length}
									events={events}
									value={null}
									label={`Step ${steps.length + 1}`}
									placeholder={steps.length ? "Then…" : "First, an event"}
									onChange={(next) => {
										setAdding(false);
										onChange(withStep(steps, steps.length, next));
									}}
								/>
							</Slot>
						</>
					) : (
						<Button
							size="sm"
							variant="secondary"
							icon={<PlusIcon />}
							onClick={() => setAdding(true)}
						>
							Add a step
						</Button>
					)}
				</Row>
			)}
		</Stack>
	);
}

/** Funnels of the project's own events, each a button that asks it. */
function StartingPoints({ onPick }: { onPick: (steps: string[]) => void }) {
	const project = useProject();
	const { data = [] } = useQuery(eventNames(project.id));
	const starts = startingPoints(data.map((event) => event.name));
	if (!starts.length) return null;
	return (
		<Row gap="xs" justifyContent="center" flexWrap>
			{starts.map((steps) => (
				<Button key={steps.join()} size="sm" variant="secondary" onClick={() => onPick(steps)}>
					{funnelName(steps, eventLabel)}
				</Button>
			))}
		</Row>
	);
}

/** The answer to take away, once the steps have it: this asks nothing of its own. */
function TakeAway({ question, title }: { question: FunnelQuestion; title: string }) {
	const project = useProject();
	const { data } = useQuery({ ...answer(project.id, question), enabled: false });
	const results = data?.results;
	return (
		<ExportMenu
			title={title}
			table={results && "steps" in results ? funnelTable(results.steps) : null}
		/>
	);
}

/** The funnel: its headline figures, each step's bar, and who is behind each. */
function Funnel({ steps, within }: { steps: readonly string[]; within: Within }) {
	const { from, stale } = useRange();
	const question = funnelQuestion(steps, within, from);
	const [opened, setOpened] = useState<Opened | null>(null);
	return (
		<>
			<Asked fallback={<Placeholder height="chart" />}>
				<Conversion question={question} within={within} stale={stale} onOpen={setOpened} />
			</Asked>
			<Panel
				open={opened !== null}
				onOpenChange={(open) => {
					if (!open) setOpened(null);
				}}
				title={
					opened
						? `${formatCount(opened.count)} ${opened.dropped ? "dropped off before" : opened.step === 1 ? "entered at" : "converted to"} step ${opened.step}`
						: ""
				}
				description={opened ? <EventName name={opened.label} /> : null}
			>
				{opened && (
					<Asked fallback={<Placeholder height="list" />}>
						<Actors question={question} opened={opened} />
					</Asked>
				)}
			</Panel>
		</>
	);
}

function Conversion({
	question,
	within,
	stale,
	onOpen,
}: {
	question: FunnelQuestion;
	within: Within;
	stale: boolean;
	onOpen: (opened: Opened) => void;
}) {
	const project = useProject();
	const { long } = useRange();
	const { data } = useSuspenseQuery(answer(project.id, question));
	const results = data.results;
	const answered = results && "steps" in results ? results.steps : [];
	const figures = figuresOf(answered);
	const first = figures[0];
	const last = figures.at(-1);
	if (!first || !last || first.persons === 0) {
		return (
			<Card title="Conversion" wide>
				<Nothing
					title={`No one did the first step in the last ${long}`}
					description="Pick another first step, or a longer range."
				/>
			</Card>
		);
	}
	const total =
		results && "total_median_seconds" in results ? (results.total_median_seconds ?? null) : null;
	return (
		<>
			<KpiRow stale={stale}>
				<Kpi label="Entered" value={formatCount(first.persons)} />
				<Kpi label="Converted" value={formatCount(last.persons)} />
				<Kpi label="Conversion" value={formatPercent(last.ofFirst)} />
				<Kpi label="Median time" value={total === null ? "–" : formatDuration(total)} />
			</KpiRow>
			<Card
				title="Conversion"
				wide
				stale={stale}
				aside={
					<Row gap="s" alignItems="center" flexWrap>
						<Text variant="small" tone="muted">
							People, within {WITHIN[within].label} of their first step
						</Text>
						<TakeAway
							question={question}
							title={funnelName(question.steps.map((step) => step.event ?? ""))}
						/>
					</Row>
				}
			>
				<FunnelSteps
					steps={figures.map((step) => ({
						step: step.step,
						label: <EventName name={step.label} />,
						persons: formatCount(step.persons),
						fill: step.ofFirst / 100,
						before: step.previousOfFirst / 100,
						facts: [
							{ label: "Of the first", value: formatPercent(step.ofFirst) },
							...(step.step > 1
								? [
										{ label: "From the step before", value: formatPercent(step.ofPrevious) },
										{ label: "Dropped", value: formatPercent(step.droppedOfPrevious) },
										{
											label: "Median time",
											value: step.medianSeconds === null ? "–" : formatDuration(step.medianSeconds),
										},
									]
								: []),
						],
						anyone: step.persons > 0,
						...(step.step > 1
							? { dropped: formatCount(step.dropped), anyoneDropped: step.dropped > 0 }
							: {}),
					}))}
					onOpen={(step, dropped) => {
						const figure = figures[step - 1];
						if (!figure) return;
						onOpen({
							step,
							dropped,
							label: figure.label,
							count: dropped ? figure.dropped : figure.persons,
						});
					}}
				/>
			</Card>
		</>
	);
}
