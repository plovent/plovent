/**
 * A live alert made or changed (API.md §5.29, "Live alerts"): the event it
 * watches, picked as the trend builder picks one; property filters, a
 * destination's, as the API compiles them; its condition and that
 * condition's fields; and how it tells. A change to the event, its filters
 * or its condition starts it over, and the form says so before it's saved.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Switch } from "@cloudflare/kumo/components/switch";
import { FunnelSimpleIcon, TrashIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { FieldWidth } from "../../components/bits.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { Problem } from "../../components/form-parts.tsx";
import { PropertyPicker } from "../../components/property-picker.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import { type AlertObject, changeAlert, createLiveAlert, isApprovalAsked } from "../../lib/api.ts";
import { eventNames } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { OPERATORS, type Operator, VALUELESS } from "../dashboards/filters.ts";
import { Approval } from "../errors/issue-actions.tsx";
import {
	type ConditionKind,
	type Draft,
	draftOf,
	EMPTY,
	editOf,
	type FilterDraft,
	inputOf,
	KINDS,
	liveOf,
	MOST_VISITORS,
	problemsOf,
	sendable,
} from "./alert.ts";

const OPERATOR_ITEMS = Object.entries(OPERATORS).map(([value, label]) => ({ value, label }));
const TYPES = [
	{ value: "event", label: "Event" },
	{ value: "person", label: "Person" },
] as const;
const OF_ITEMS = [
	{ value: "events", label: "Events" },
	{ value: "visitors", label: "Visitors" },
] as const;

/** The most filters the form holds: a destination's filters are short. */
const MOST_FILTERS = 10;

/** A live alert's form: a new one where `alert` is null, else that alert's. */
export function LiveAlertForm({
	alert,
	onDone,
}: {
	alert: AlertObject | null;
	/** Saved, or cancelled: the alert as saved, where it was. */
	onDone: (saved: AlertObject | null) => void;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState<Draft>(() => (alert ? draftOf(alert) : EMPTY));
	const set = (change: Partial<Draft>) => setDraft((previous) => ({ ...previous, ...change }));
	const save = useMutation({
		mutationFn: () =>
			alert
				? changeAlert(project.id, alert.id, editOf(alert, draft))
				: createLiveAlert(project.id, inputOf(draft)),
		onSuccess: async (saved) => {
			await queryClient.invalidateQueries({ queryKey: ["alerts", project.id] });
			if (!isApprovalAsked(saved)) onDone(saved);
		},
	});
	const problems = problemsOf(draft);
	const changed = alert === null || Object.keys(editOf(alert, draft)).length > 0;
	const restarts =
		alert !== null && JSON.stringify(liveOf(draft)) !== JSON.stringify(liveOf(draftOf(alert)));
	return (
		<Stack gap="l">
			<FieldWidth>
				<Input
					label="Name"
					description="Left blank, it's named for what it watches."
					size="sm"
					maxLength={255}
					value={draft.name}
					onChange={(event) => set({ name: event.target.value })}
					error={problems.name}
				/>
			</FieldWidth>
			<Stack gap="xs">
				<Text variant="small" weight="medium">
					Event
				</Text>
				<FieldWidth>
					<Asked fallback={<Placeholder height="kpi" />}>
						<EventChoice value={draft.event} onChange={(event) => set({ event })} />
					</Asked>
				</FieldWidth>
				{problems.event && <Problem>{problems.event}</Problem>}
			</Stack>
			<Filters
				filters={draft.filters}
				kept={draft.kept.length}
				onChange={(filters) => set({ filters })}
			/>
			{problems.filter && <Problem>{problems.filter}</Problem>}
			<Switch
				label="Leave out test accounts"
				checked={draft.testAccounts}
				onCheckedChange={(testAccounts) => set({ testAccounts })}
			/>
			<Stack gap="s">
				<Text variant="small" weight="medium">
					Fires on
				</Text>
				<FieldWidth>
					<Select
						aria-label="What it fires on"
						size="sm"
						value={draft.kind}
						onValueChange={(next) => {
							if (typeof next === "string") set({ kind: next as ConditionKind });
						}}
						items={KINDS.map(({ value, label }) => ({ value, label }))}
					>
						{KINDS.map(({ value, label }) => (
							<Select.Option key={value} value={value}>
								{label}
							</Select.Option>
						))}
					</Select>
				</FieldWidth>
				<ConditionFields draft={draft} set={set} problems={problems} />
			</Stack>
			<Stack gap="s">
				<Switch
					label="Say when it stops firing"
					checked={draft.notifyResolve}
					onCheckedChange={(notifyResolve) => set({ notifyResolve })}
				/>
				<FieldWidth>
					<Input
						label="Tell again after, in minutes"
						description="While it keeps firing. Blank: once a firing."
						size="sm"
						inputMode="numeric"
						value={draft.renotify}
						onChange={(event) => set({ renotify: event.target.value })}
						error={problems.renotify}
					/>
				</FieldWidth>
			</Stack>
			{restarts && (
				<Text variant="small" tone="muted" wrap="pretty">
					A new event, filter or condition starts it over: what it has counted is forgotten.
				</Text>
			)}
			{save.error && (
				<Banner
					variant="error"
					title={alert ? "Not changed" : "Not made"}
					description={save.error.message}
				/>
			)}
			{save.data && isApprovalAsked(save.data) && <Approval asked={save.data} />}
			<Row gap="s" alignItems="center">
				<Button
					size="sm"
					variant="primary"
					loading={save.isPending}
					disabled={!sendable(draft) || !changed}
					onClick={() => save.mutate()}
				>
					{alert ? "Save" : "Make the alert"}
				</Button>
				<Button size="sm" variant="ghost" disabled={save.isPending} onClick={() => onDone(null)}>
					Cancel
				</Button>
			</Row>
		</Stack>
	);
}

/** The event picked from the project's, busiest first: never `$exception`, which alerts on its own. */
function EventChoice({ value, onChange }: { value: string | null; onChange: (e: string) => void }) {
	const project = useProject();
	const { data } = useSuspenseQuery(eventNames(project.id));
	return (
		<EventPicker
			events={data.map((event) => event.name).filter((name) => name !== "$exception")}
			value={value}
			label="Event"
			onChange={onChange}
		/>
	);
}

/** The fields of the condition picked. */
function ConditionFields({
	draft,
	set,
	problems,
}: {
	draft: Draft;
	set: (change: Partial<Draft>) => void;
	problems: ReturnType<typeof problemsOf>;
}) {
	const project = useProject();
	const minutes = (min: number) => (
		<FieldWidth>
			<Input
				label="Window, in minutes"
				description={`${min} to 60, the last that many by arrival.`}
				size="sm"
				inputMode="numeric"
				value={draft.window}
				onChange={(event) => set({ window: event.target.value })}
				error={problems.window}
			/>
		</FieldWidth>
	);
	switch (draft.kind) {
		case "count":
			return (
				<Row gap="s" alignItems="start" flexWrap>
					<FieldWidth>
						<Input
							label="At least"
							description={
								draft.of === "visitors"
									? `${MOST_VISITORS.toLocaleString("en-US")} at most: a minute keeps no more.`
									: "Fires at this many or more."
							}
							size="sm"
							inputMode="numeric"
							value={draft.above}
							onChange={(event) => set({ above: event.target.value })}
							error={problems.above}
						/>
					</FieldWidth>
					<Stack gap="xs">
						<Text variant="small">Counting</Text>
						<Select
							aria-label="Counting"
							size="sm"
							value={draft.of}
							onValueChange={(next) => {
								if (next === "events" || next === "visitors") set({ of: next });
							}}
							items={OF_ITEMS.map(({ value, label }) => ({ value, label }))}
						>
							{OF_ITEMS.map(({ value, label }) => (
								<Select.Option key={value} value={value}>
									{label}
								</Select.Option>
							))}
						</Select>
					</Stack>
					{minutes(1)}
				</Row>
			);
		case "stopped":
			return (
				<Stack gap="xs">
					{minutes(5)}
					<Text variant="small" tone="muted" wrap="pretty">
						Judged where the last 7 days expect 3 or more in a window at that hour, read from the
						table once a day: a quiet hour is never told it stopped.
					</Text>
				</Stack>
			);
		case "spike":
			return (
				<Stack gap="xs">
					<Row gap="s" alignItems="start" flexWrap>
						<FieldWidth>
							<Input
								label="At least, in 5 minutes"
								size="sm"
								inputMode="numeric"
								value={draft.minCount}
								onChange={(event) => set({ minCount: event.target.value })}
								error={problems.minCount}
							/>
						</FieldWidth>
						<FieldWidth>
							<Input
								label="Times the hour before"
								size="sm"
								inputMode="decimal"
								value={draft.multiplier}
								onChange={(event) => set({ multiplier: event.target.value })}
								error={problems.multiplier}
							/>
						</FieldWidth>
					</Row>
					<Text variant="small" tone="muted" wrap="pretty">
						The last 5 minutes against the mean 5 minutes of the hour before, as error spikes are
						judged.
					</Text>
				</Stack>
			);
		case "first_seen":
			return (
				<Stack gap="xs">
					<Row gap="s" alignItems="center" flexWrap>
						<Select
							aria-label="Whose property"
							size="sm"
							value={draft.propertyType}
							onValueChange={(next) => {
								if (next === "event" || next === "person") {
									set({ propertyType: next, property: null });
								}
							}}
							items={TYPES.map(({ value, label }) => ({ value, label }))}
						>
							{TYPES.map(({ value, label }) => (
								<Select.Option key={value} value={value}>
									{label}
								</Select.Option>
							))}
						</Select>
						<FieldWidth>
							<PropertyPicker
								project={project.id}
								type={draft.propertyType}
								value={draft.property}
								label="Property"
								onChange={(property) => set({ property })}
								onClear={() => set({ property: null })}
							/>
						</FieldWidth>
					</Row>
					{problems.property && <Problem>{problems.property}</Problem>}
					<Text variant="small" tone="muted" wrap="pretty">
						Each value not seen in the last 90 days is told, named in the notice: a country, a
						referrer, a campaign. Never one that names a person.
					</Text>
				</Stack>
			);
	}
}

/** A destination's property filters, each a row: whose, which property, how compared, and a value. */
function Filters({
	filters,
	kept,
	onChange,
}: {
	filters: readonly FilterDraft[];
	/** Filters the form can't show, kept as they are. */
	kept: number;
	onChange: (filters: FilterDraft[]) => void;
}) {
	const project = useProject();
	const change = (i: number, next: Partial<FilterDraft>) =>
		onChange(filters.map((one, j) => (j === i ? { ...one, ...next } : one)));
	return (
		<Stack gap="s">
			{filters.map((one, i) => (
				// A filter is its place: the same property may be filtered twice.
				// oxlint-disable-next-line react/no-array-index-key
				<Row key={i} gap="xs" alignItems="center" flexWrap>
					<Text variant="small" tone="muted">
						{i === 0 ? "Where" : "and"}
					</Text>
					<Select
						aria-label={`Filter ${i + 1}'s kind`}
						size="sm"
						value={one.type}
						onValueChange={(next) => {
							if (next === "event" || next === "person") change(i, { type: next, key: "" });
						}}
						items={TYPES.map(({ value, label }) => ({ value, label }))}
					>
						{TYPES.map(({ value, label }) => (
							<Select.Option key={value} value={value}>
								{label}
							</Select.Option>
						))}
					</Select>
					<FieldWidth>
						<PropertyPicker
							project={project.id}
							type={one.type}
							value={one.key || null}
							label={`Filter ${i + 1}'s property`}
							onChange={(key) => change(i, { key })}
							onClear={() => change(i, { key: "" })}
						/>
					</FieldWidth>
					<Select
						aria-label={`Filter ${i + 1}'s comparison`}
						size="sm"
						value={one.operator}
						onValueChange={(next) => {
							if (typeof next === "string" && next in OPERATORS) {
								change(i, { operator: next as Operator });
							}
						}}
						items={OPERATOR_ITEMS}
					>
						{OPERATOR_ITEMS.map((choice) => (
							<Select.Option key={choice.value} value={choice.value}>
								{choice.label}
							</Select.Option>
						))}
					</Select>
					{!VALUELESS.includes(one.operator) && (
						<Input
							aria-label={`Filter ${i + 1}'s value`}
							placeholder="Value"
							size="sm"
							value={one.value}
							onChange={(event) => change(i, { value: event.target.value })}
						/>
					)}
					<Button
						size="sm"
						variant="ghost"
						icon={<TrashIcon />}
						aria-label={`Take out filter ${i + 1}`}
						onClick={() => onChange(filters.filter((_, j) => j !== i))}
					/>
				</Row>
			))}
			<Row gap="s" alignItems="center" flexWrap>
				{filters.length < MOST_FILTERS && (
					<Button
						size="sm"
						variant="secondary"
						icon={<FunnelSimpleIcon />}
						onClick={() =>
							onChange([...filters, { type: "event", key: "", operator: "exact", value: "" }])
						}
					>
						{filters.length ? "Add a filter" : "Filter by a property"}
					</Button>
				)}
				{kept > 0 && (
					<Text variant="small" tone="muted" wrap="pretty">
						{kept === 1 ? "1 filter" : `${kept} filters`} made through the API, kept as{" "}
						{kept === 1 ? "it is" : "they are"}.
					</Text>
				)}
			</Row>
		</Stack>
	);
}
