/**
 * One metric picked (API.md §5.18): a funnel of steps after seeing the
 * change, a mean of an event (its count, sessions, people, or a property's
 * sum or average), a ratio of two events, or coming back to do something
 * within days; and which way it should move. Events are picked from the
 * project's, busiest first, as the Funnels screen picks them.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";

import { EventPicker } from "../../components/event-picker.tsx";
import { FormPart, Problem } from "../../components/form-parts.tsx";
import type { MeanMath, MetricDraft, MetricKind, Problems } from "./draft.ts";

const KINDS: ReadonlyArray<{ value: MetricKind; label: string }> = [
	{ value: "funnel", label: "Conversion: a funnel" },
	{ value: "mean", label: "Mean: an event per person" },
	{ value: "ratio", label: "Ratio: one event per another" },
	{ value: "retention", label: "Retention: coming back" },
];

const MATHS: ReadonlyArray<{ value: MeanMath; label: string }> = [
	{ value: "total", label: "How many times" },
	{ value: "unique_session", label: "In how many sessions" },
	{ value: "dau", label: "Whether at all" },
	{ value: "sum", label: "Sum of a property" },
	{ value: "avg", label: "Average of a property" },
];

const GOALS = [
	{ value: "increase", label: "Should go up" },
	{ value: "decrease", label: "Should go down" },
] as const;

function Choose<T extends string>({
	label,
	value,
	choices,
	onChange,
}: {
	label: string;
	value: T;
	choices: ReadonlyArray<{ value: T; label: string }>;
	onChange: (value: T) => void;
}) {
	return (
		<Select
			label={label}
			size="sm"
			value={value}
			onValueChange={(next) => {
				const found = choices.find((choice) => choice.value === next);
				if (found) onChange(found.value);
			}}
			items={choices.map((choice) => ({ value: choice.value, label: choice.label }))}
		>
			{choices.map((choice) => (
				<Select.Option key={choice.value} value={choice.value}>
					{choice.label}
				</Select.Option>
			))}
		</Select>
	);
}

/** A picker of one event, its label above it and what's wrong below it. */
function Picked({
	label,
	events,
	value,
	onChange,
	problem,
	placeholder,
}: {
	label: string;
	events: readonly string[];
	value: string | null;
	onChange: (event: string | null) => void;
	problem: string | undefined;
	placeholder?: string;
}) {
	return (
		<Stack gap="2xs">
			<Text variant="small" weight="medium">
				{label}
			</Text>
			<EventPicker
				events={events}
				value={value}
				label={label}
				placeholder={placeholder}
				onChange={onChange}
				onClear={() => onChange(null)}
			/>
			{problem && <Problem>{problem}</Problem>}
		</Stack>
	);
}

export function MetricForm({
	metric,
	onChange,
	events,
	at,
	problems,
}: {
	metric: MetricDraft;
	onChange: (metric: MetricDraft) => void;
	events: readonly string[];
	/** Where its problems are kept: `primary`, `secondary.0`… */
	at: string;
	problems: Problems;
}) {
	const set = (change: Partial<MetricDraft>) => onChange({ ...metric, ...change });
	return (
		<Stack gap="s">
			<Row gap="s" flexWrap alignItems="start">
				<Choose
					label="Measures"
					value={metric.kind}
					choices={KINDS}
					onChange={(kind) => set({ kind })}
				/>
				<Choose
					label="Goal"
					value={metric.goal}
					choices={GOALS}
					onChange={(goal) => set({ goal })}
				/>
				<Input
					label="Name"
					size="sm"
					placeholder="Said from what it counts"
					maxLength={400}
					value={metric.name}
					onChange={(event) => set({ name: event.target.value })}
				/>
			</Row>
			{metric.kind === "funnel" && (
				<Stack gap="xs">
					<Text variant="small" weight="medium">
						Steps after seeing the change, in order
					</Text>
					<Row as="ol" gap="s" flexWrap alignItems="center">
						{metric.steps.map((step, i) => (
							// A step is its place: the same event may be two steps.
							// oxlint-disable-next-line react/no-array-index-key
							<Row as="li" key={i} gap="2xs" alignItems="center">
								<EventPicker
									events={events}
									value={step}
									label={`Step ${i + 1}`}
									onChange={(event) => {
										const steps = [...metric.steps];
										steps[i] = event;
										set({ steps });
									}}
									onClear={() => set({ steps: metric.steps.filter((_, j) => j !== i) })}
								/>
							</Row>
						))}
						{metric.steps.length < 20 && (
							<Row as="li">
								<EventPicker
									events={events}
									value={null}
									label={`Step ${metric.steps.length + 1}`}
									placeholder={metric.steps.length ? "Then…" : "Pick the goal's event"}
									onChange={(event) => set({ steps: [...metric.steps, event] })}
								/>
							</Row>
						)}
					</Row>
					{problems[`${at}.steps`] && <Problem>{problems[`${at}.steps`]}</Problem>}
				</Stack>
			)}
			{metric.kind === "mean" && (
				<Row gap="s" flexWrap alignItems="start">
					<Choose
						label="Counts"
						value={metric.math}
						choices={MATHS}
						onChange={(math) => set({ math })}
					/>
					<Picked
						label="Of the event"
						events={events}
						value={metric.event}
						onChange={(event) => set({ event })}
						problem={problems[`${at}.event`]}
					/>
					{(metric.math === "sum" || metric.math === "avg") && (
						<Input
							label="Property"
							size="sm"
							placeholder="revenue"
							value={metric.property}
							onChange={(event) => set({ property: event.target.value })}
							error={problems[`${at}.property`]}
						/>
					)}
				</Row>
			)}
			{metric.kind === "ratio" && (
				<Row gap="s" flexWrap alignItems="start">
					<Picked
						label="Counts"
						events={events}
						value={metric.event}
						onChange={(event) => set({ event })}
						problem={problems[`${at}.event`]}
					/>
					<Picked
						label="Per"
						events={events}
						value={metric.denominator}
						onChange={(denominator) => set({ denominator })}
						problem={problems[`${at}.denominator`]}
					/>
				</Row>
			)}
			{metric.kind === "retention" && (
				<Row gap="s" flexWrap alignItems="start">
					<Picked
						label="Starting from"
						events={events}
						value={metric.event}
						placeholder="Seeing the change"
						onChange={(event) => set({ event })}
						problem={undefined}
					/>
					<Picked
						label="They come back to"
						events={events}
						value={metric.completion}
						onChange={(completion) => set({ completion })}
						problem={problems[`${at}.completion`]}
					/>
					<Input
						label="Within, days"
						size="sm"
						inputMode="numeric"
						value={metric.windowDays}
						onChange={(event) => set({ windowDays: event.target.value })}
						error={problems[`${at}.windowDays`]}
					/>
				</Row>
			)}
		</Stack>
	);
}

/** The metrics that must not get worse: an experiment's guardrails, unless it names others. */
export function SecondaryMetrics({
	metrics,
	onChange,
	events,
	problems,
	make,
}: {
	metrics: MetricDraft[];
	onChange: (metrics: MetricDraft[]) => void;
	events: readonly string[];
	problems: Problems;
	make: () => MetricDraft;
}) {
	return (
		<Stack gap="m">
			{metrics.map((metric, i) => (
				// oxlint-disable-next-line react/no-array-index-key
				<FormPart key={i}>
					<Stack gap="s">
						<MetricForm
							metric={metric}
							events={events}
							at={`secondary.${i}`}
							problems={problems}
							onChange={(next) => onChange(metrics.map((one, j) => (j === i ? next : one)))}
						/>
						<Row>
							<Button
								size="sm"
								variant="ghost"
								onClick={() => onChange(metrics.filter((_, j) => j !== i))}
							>
								Take it out
							</Button>
						</Row>
					</Stack>
				</FormPart>
			))}
			<Row>
				<Button
					size="sm"
					variant="secondary"
					icon={<PlusIcon />}
					onClick={() => onChange([...metrics, make()])}
				>
					Add a guardrail metric
				</Button>
			</Row>
		</Stack>
	);
}
