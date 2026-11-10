/**
 * A dynamic cohort's conditions, edited: all of them or any, each a person
 * property compared, or an event done, or not, in the last so many days,
 * weeks or months (`conditions.ts`).
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { LightningIcon, UserIcon, XIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";

import { FieldWidth } from "../../components/bits.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { Segmented } from "../../components/shell.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import { eventNames } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import {
	type Condition,
	type Conditions,
	type Match,
	OPERATORS,
	type Operator,
	PERIODS,
	type Period,
	VALUELESS,
} from "./conditions.ts";

const MATCHES = [
	{ value: "AND", label: "All of these" },
	{ value: "OR", label: "Any of these" },
] as const;

export const NEW_PROPERTY: Condition = { kind: "property", key: "", operator: "exact", value: "" };
export const NEW_EVENT: Condition = {
	kind: "event",
	event: "",
	did: true,
	count: 30,
	period: "day",
};

export function ConditionEditor({
	value,
	onChange,
}: {
	value: Conditions;
	onChange: (value: Conditions) => void;
}) {
	const set = (i: number, condition: Condition) =>
		onChange({
			...value,
			conditions: value.conditions.map((one, at) => (at === i ? condition : one)),
		});
	const remove = (i: number) =>
		onChange({ ...value, conditions: value.conditions.filter((_, at) => at !== i) });
	const add = (condition: Condition) =>
		onChange({ ...value, conditions: [...value.conditions, condition] });
	return (
		<Stack gap="s">
			<Row gap="s" alignItems="center" flexWrap>
				<Text variant="small" tone="muted">
					People who match
				</Text>
				<Segmented
					label="Match"
					value={value.match}
					options={MATCHES}
					onChange={(match) => onChange({ ...value, match: match as Match })}
				/>
			</Row>
			<Stack as="ol" gap="s">
				{value.conditions.map((condition, i) => (
					// A condition is its place in the list.
					// oxlint-disable-next-line react/no-array-index-key
					<Row as="li" key={i} gap="xs" alignItems="end" flexWrap>
						{condition.kind === "property" ? (
							<PropertyCondition condition={condition} onChange={(next) => set(i, next)} />
						) : (
							<Asked fallback={<Placeholder height="kpi" />}>
								<EventCondition condition={condition} onChange={(next) => set(i, next)} />
							</Asked>
						)}
						<Button
							size="sm"
							variant="ghost"
							shape="square"
							icon={<XIcon />}
							aria-label="Take out this condition"
							onClick={() => remove(i)}
						/>
					</Row>
				))}
			</Stack>
			<Row gap="xs" alignItems="center" flexWrap>
				<Text variant="small" tone="muted">
					Add
				</Text>
				<Button size="sm" variant="secondary" icon={<UserIcon />} onClick={() => add(NEW_PROPERTY)}>
					A property
				</Button>
				<Button
					size="sm"
					variant="secondary"
					icon={<LightningIcon />}
					onClick={() => add(NEW_EVENT)}
				>
					An event
				</Button>
			</Row>
		</Stack>
	);
}

function PropertyCondition({
	condition,
	onChange,
}: {
	condition: Extract<Condition, { kind: "property" }>;
	onChange: (condition: Condition) => void;
}) {
	const operators = Object.entries(OPERATORS).map(([value, label]) => ({ value, label }));
	return (
		<>
			<Input
				label="Property"
				placeholder="email, plan, $geoip_country_code"
				size="sm"
				value={condition.key}
				onChange={(event) => onChange({ ...condition, key: event.target.value })}
			/>
			<Select
				label="Is"
				size="sm"
				value={condition.operator}
				onValueChange={(next) => {
					if (typeof next === "string" && next in OPERATORS)
						onChange({ ...condition, operator: next as Operator });
				}}
				items={operators}
			>
				{operators.map((operator) => (
					<Select.Option key={operator.value} value={operator.value}>
						{operator.label}
					</Select.Option>
				))}
			</Select>
			{!VALUELESS.includes(condition.operator) && (
				<Input
					label="Value"
					size="sm"
					value={condition.value}
					onChange={(event) => onChange({ ...condition, value: event.target.value })}
				/>
			)}
		</>
	);
}

const DID = [
	{ value: "did", label: "Did" },
	{ value: "didnt", label: "Didn't do" },
];

function EventCondition({
	condition,
	onChange,
}: {
	condition: Extract<Condition, { kind: "event" }>;
	onChange: (condition: Condition) => void;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(eventNames(project.id));
	const periods = Object.entries(PERIODS).map(([value, label]) => ({ value, label }));
	return (
		<>
			<Select
				label="They"
				size="sm"
				value={condition.did ? "did" : "didnt"}
				onValueChange={(next) => onChange({ ...condition, did: next === "did" })}
				items={DID}
			>
				{DID.map((one) => (
					<Select.Option key={one.value} value={one.value}>
						{one.label}
					</Select.Option>
				))}
			</Select>
			<FieldWidth>
				<EventPicker
					events={data.map((event) => event.name)}
					value={condition.event || null}
					label="Event"
					onChange={(event) => onChange({ ...condition, event })}
					onClear={() => onChange({ ...condition, event: "" })}
				/>
			</FieldWidth>
			<Input
				label="In the last"
				size="sm"
				type="number"
				min={1}
				className="w-20"
				value={String(condition.count)}
				onChange={(event) => onChange({ ...condition, count: Number(event.target.value) })}
			/>
			<Select
				aria-label="Period"
				size="sm"
				value={condition.period}
				onValueChange={(next) => {
					if (typeof next === "string" && next in PERIODS)
						onChange({ ...condition, period: next as Period });
				}}
				items={periods}
			>
				{periods.map((period) => (
					<Select.Option key={period.value} value={period.value}>
						{period.label}
					</Select.Option>
				))}
			</Select>
		</>
	);
}
