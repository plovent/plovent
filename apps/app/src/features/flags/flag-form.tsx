/**
 * A flag's form, to make one or change one whole (FLAGS.md §5): its key and
 * name, what it returns — on or off, text for variants, a number, or a JSON
 * payload — what it gives anyone no rule decides, and its rules, put in order by hand,
 * each for everyone or those its conditions match (a person's or a group's
 * property, a cohort, another flag's value): everyone in it, a share of
 * them, or a split between variants by weight. Checked as it's typed where
 * the form can tell; the API says the rest, in its words.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Switch } from "@cloudflare/kumo/components/switch";
import { PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { DragEnds, DragList, DragRow, MoveButtons } from "../../components/drag-list.tsx";
import { FormPart, Problem } from "../../components/form-parts.tsx";
import { movedTo, useDragList, useRowKeys } from "../../lib/drag-list.ts";
import { cohorts } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import {
	type ConditionDraft,
	type ConditionType,
	type FlagDraft,
	newCondition,
	newRule,
	OPERATOR_CHOICES,
	type Operator,
	type Problems,
	type Returns,
	type RuleDraft,
	type RuleKind,
	type VariantDraft,
} from "./draft.ts";

const RETURNS: ReadonlyArray<{ value: Returns; label: string }> = [
	{ value: "boolean", label: "On or off" },
	{ value: "string", label: "Variants, as text" },
	{ value: "number", label: "A number" },
	{ value: "object", label: "A JSON payload" },
];

const KINDS: ReadonlyArray<{ value: RuleKind; label: string }> = [
	{ value: "targeted_release", label: "Everyone it matches" },
	{ value: "percentage_rollout", label: "A share of them" },
	{ value: "experiment", label: "A split between variants" },
];

const CONDITIONS: ReadonlyArray<{ value: ConditionType; label: string }> = [
	{ value: "person", label: "Person property" },
	{ value: "group", label: "Group property" },
	{ value: "cohort", label: "Cohort" },
	{ value: "flag", label: "Another flag" },
];

const RUNTIMES = [
	{ value: "all", label: "Browser and server" },
	{ value: "client", label: "Browser only" },
	{ value: "server", label: "Server only" },
] as const;

/** A select of a few choices, its label above it. */
function Choose<T extends string>({
	label,
	value,
	choices,
	onChange,
	disabled,
}: {
	label: string;
	value: T;
	choices: ReadonlyArray<{ value: T; label: string }>;
	onChange: (value: T) => void;
	disabled?: boolean;
}) {
	return (
		<Select
			label={label}
			size="sm"
			value={value}
			disabled={disabled}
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

/** A value of the flag's return type: on or off, text, a number or JSON. */
function ValueInput({
	label,
	returns,
	value,
	onChange,
	error,
	optional,
	placeholder,
}: {
	label: string;
	returns: Returns;
	value: string;
	onChange: (value: string) => void;
	error?: string | undefined;
	/** Where nothing is a choice: the default, which leaves it to the SDK's caller. */
	optional?: boolean;
	placeholder?: string;
}) {
	if (returns === "boolean") {
		const choices = [
			{ value: "true", label: "On (true)" },
			{ value: "false", label: "Off (false)" },
			...(optional ? [{ value: "", label: "Nothing: the caller's default" }] : []),
		];
		return <Choose label={label} value={value} choices={choices} onChange={onChange} />;
	}
	if (returns === "object") {
		return (
			<InputArea
				label={label}
				size="sm"
				rows={3}
				placeholder={placeholder ?? '{"color": "blue"}'}
				value={value}
				onValueChange={onChange}
				error={error}
			/>
		);
	}
	return (
		<Input
			label={label}
			size="sm"
			inputMode={returns === "number" ? "decimal" : undefined}
			placeholder={placeholder}
			value={value}
			onChange={(event) => onChange(event.target.value)}
			error={error}
		/>
	);
}

export function FlagForm({
	draft,
	onChange,
	problems,
	making,
	children,
}: {
	draft: FlagDraft;
	onChange: (draft: FlagDraft) => void;
	/** What's wrong, shown beside each field once the person has tried to send it. */
	problems: Problems;
	/** Making one: its key and what it returns are set now, and fixed after. */
	making: boolean;
	/** Its buttons and what sending it answered. */
	children: ReactNode;
}) {
	const set = (change: Partial<FlagDraft>) => onChange({ ...draft, ...change });
	const setRule = (index: number, rule: RuleDraft | null) => {
		const rules = [...draft.rules];
		if (rule === null) rules.splice(index, 1);
		else rules[index] = rule;
		set({ rules });
	};
	const keys = useRowKeys(draft.rules);
	const drag = useDragList({
		keys,
		nameOf: (at) => `rule ${at + 1}`,
		onMove: (from, gap) => set({ rules: movedTo(draft.rules, from, gap) }),
	});
	return (
		<Stack gap="l">
			<Row gap="s" flexWrap alignItems="start">
				{making && (
					<Input
						label="Key"
						description="What the site's code asks for: letters, digits, _ and -"
						size="sm"
						placeholder="checkout-v2"
						value={draft.key}
						onChange={(event) => set({ key: event.target.value })}
						error={problems.key}
					/>
				)}
				<Input
					label="Name"
					size="sm"
					placeholder="Checkout v2"
					maxLength={400}
					value={draft.name}
					onChange={(event) => set({ name: event.target.value })}
				/>
			</Row>
			<Row gap="s" flexWrap alignItems="start">
				<Choose
					label="Returns"
					value={draft.returnType}
					choices={RETURNS}
					disabled={!making}
					onChange={(returnType) =>
						set({
							returnType,
							defaultValue: returnType === "boolean" ? "false" : "",
							rules: draft.rules.map((rule) => ({
								...rule,
								kind:
									returnType === "boolean" && rule.kind === "experiment"
										? "percentage_rollout"
										: rule.kind,
								value: returnType === "boolean" ? "true" : "",
							})),
						})
					}
				/>
				<ValueInput
					label="Anyone else gets"
					returns={draft.returnType}
					value={draft.defaultValue}
					onChange={(defaultValue) => set({ defaultValue })}
					error={problems.default}
					optional
					placeholder="Nothing: the caller's default"
				/>
				<Choose
					label="Evaluated in"
					value={draft.runtime}
					choices={RUNTIMES}
					onChange={(runtime) => set({ runtime })}
				/>
				<Input
					label="Group type"
					description="Empty for people; 0 to 4 assigns groups of that type"
					size="sm"
					inputMode="numeric"
					value={draft.groupType}
					onChange={(event) => set({ groupType: event.target.value })}
					error={problems.groupType}
				/>
			</Row>
			<Switch
				label={draft.active ? "On: its rules decide" : "Off: everyone gets the default"}
				checked={draft.active}
				onCheckedChange={(active) => set({ active })}
			/>
			<Stack gap="m">
				<Text weight="medium">Rules, tried in order: the first that matches decides</Text>
				{draft.rules.length === 0 && (
					<Text variant="small" tone="muted">
						No rules: everyone gets the default.
					</Text>
				)}
				<DragList ref={drag.list}>
					{draft.rules.map((rule, index) => (
						<DragRow key={keys[index]} {...drag.row(index)}>
							<RuleForm
								index={index}
								rule={rule}
								returns={draft.returnType}
								problems={problems}
								onChange={(next) => setRule(index, next)}
								onRemove={() => setRule(index, null)}
								moves={draft.rules.length > 1 && <MoveButtons {...drag.steps(index)} />}
							/>
						</DragRow>
					))}
				</DragList>
				<DragEnds {...drag.ends} />
				<Row>
					<Button
						size="sm"
						variant="secondary"
						icon={<PlusIcon />}
						onClick={() => set({ rules: [...draft.rules, newRule(draft.returnType)] })}
					>
						Add a rule
					</Button>
				</Row>
			</Stack>
			{children}
		</Stack>
	);
}

function RuleForm({
	index,
	rule,
	returns,
	problems,
	onChange,
	onRemove,
	moves,
}: {
	index: number;
	rule: RuleDraft;
	returns: Returns;
	problems: Problems;
	onChange: (rule: RuleDraft) => void;
	onRemove: () => void;
	/** What moves it by a press. */
	moves: ReactNode;
}) {
	const at = `rules.${index}`;
	const set = (change: Partial<RuleDraft>) => onChange({ ...rule, ...change });
	const kinds = returns === "boolean" ? KINDS.filter((kind) => kind.value !== "experiment") : KINDS;
	const setCondition = (c: number, condition: ConditionDraft | null) => {
		const conditions = [...rule.conditions];
		if (condition === null) conditions.splice(c, 1);
		else conditions[c] = condition;
		set({ conditions });
	};
	return (
		<FormPart>
			<Stack gap="s">
				<Row gap="s" justifyContent="between" alignItems="center" flexWrap>
					<Text variant="small" tone="muted">
						{index === 0 ? "First" : "Then"}
					</Text>
					<Row gap="xs">
						{moves}
						<Button size="sm" variant="ghost" icon={<TrashIcon />} onClick={onRemove}>
							Take out
						</Button>
					</Row>
				</Row>
				<Stack gap="xs">
					<Text variant="small" weight="medium">
						{rule.conditions.length === 0 ? "For everyone" : "For those who match every condition"}
					</Text>
					{rule.conditions.map((condition, c) => (
						<ConditionForm
							// oxlint-disable-next-line react/no-array-index-key
							key={c}
							condition={condition}
							at={`${at}.conditions.${c}`}
							problems={problems}
							onChange={(next) => setCondition(c, next)}
							onRemove={() => setCondition(c, null)}
						/>
					))}
					<Row>
						<Button
							size="sm"
							variant="ghost"
							icon={<PlusIcon />}
							onClick={() => set({ conditions: [...rule.conditions, newCondition()] })}
						>
							Add a condition
						</Button>
					</Row>
				</Stack>
				<Row gap="s" flexWrap alignItems="start">
					<Choose
						label="They get"
						value={rule.kind}
						choices={kinds}
						onChange={(kind) =>
							onChange({
								...newRule(returns, kind),
								conditions: rule.conditions,
								...(rule.kept ? { kept: rule.kept } : {}),
							})
						}
					/>
					{rule.kind !== "targeted_release" && (
						<Input
							label="Share, %"
							size="sm"
							inputMode="decimal"
							value={rule.rollout}
							onChange={(event) => set({ rollout: event.target.value })}
							error={problems[`${at}.rollout`]}
						/>
					)}
					{rule.kind !== "experiment" && (
						<ValueInput
							label="Value"
							returns={returns}
							value={rule.value}
							onChange={(value) => set({ value })}
							error={problems[`${at}.value`]}
						/>
					)}
					{rule.kind !== "targeted_release" && (
						<Choose
							label="Outside the share"
							value={rule.onMiss}
							choices={[
								{ value: "return_default", label: "Get the default" },
								{ value: "continue", label: "Go on to the next rule" },
							]}
							onChange={(onMiss) => set({ onMiss })}
						/>
					)}
				</Row>
				{rule.kind === "experiment" && (
					<VariantsForm
						variants={rule.variants}
						returns={returns}
						at={at}
						problems={problems}
						onChange={(variants) => set({ variants })}
					/>
				)}
			</Stack>
		</FormPart>
	);
}

/**
 * A cohort, picked by its name from the project's cohorts; typed by its id
 * while they load, or where none can be read. A cohort the condition names
 * that the list lacks stays chosen, by its id.
 */
function CohortChoice({
	value,
	error,
	onChange,
}: {
	value: string;
	error?: string | undefined;
	onChange: (value: string) => void;
}) {
	const project = useProject();
	const { data } = useQuery({ ...cohorts(project.id), retry: false });
	if (!data || data.length === 0)
		return (
			<Input
				label="Cohort id"
				size="sm"
				inputMode="numeric"
				value={value}
				onChange={(event) => onChange(event.target.value)}
				error={error}
			/>
		);
	const choices = data.map((cohort) => ({
		value: String(cohort.id),
		label: cohort.name ?? `Cohort ${cohort.id}`,
	}));
	if (value !== "" && !choices.some((choice) => choice.value === value))
		choices.push({ value, label: `Cohort ${value}` });
	return (
		<Stack gap="xs">
			<Choose
				label="Cohort"
				value={value}
				choices={value === "" ? [{ value: "", label: "Pick a cohort" }, ...choices] : choices}
				onChange={onChange}
			/>
			{error ? <Problem>{error}</Problem> : null}
		</Stack>
	);
}

function ConditionForm({
	condition,
	at,
	problems,
	onChange,
	onRemove,
}: {
	condition: ConditionDraft;
	at: string;
	problems: Problems;
	onChange: (condition: ConditionDraft) => void;
	onRemove: () => void;
}) {
	const set = (change: Partial<ConditionDraft>) => onChange({ ...condition, ...change });
	const unary = condition.operator === "is_set" || condition.operator === "is_not_set";
	return (
		<Row gap="xs" flexWrap alignItems="start">
			<Choose
				label="Condition"
				value={condition.type}
				choices={CONDITIONS}
				onChange={(type) => set({ type, operator: "exact", value: "", key: "", kept: undefined })}
			/>
			{condition.type === "cohort" ? (
				<>
					<Choose
						label="Is"
						value={condition.operator === "is_not" ? "is_not" : "exact"}
						choices={[
							{ value: "exact", label: "in" },
							{ value: "is_not", label: "not in" },
						]}
						onChange={(operator) => set({ operator })}
					/>
					<CohortChoice
						value={condition.value}
						error={problems[`${at}.value`]}
						onChange={(value) => set({ value })}
					/>
				</>
			) : condition.type === "flag" ? (
				<>
					<Input
						label="Flag key"
						size="sm"
						value={condition.key}
						onChange={(event) => set({ key: event.target.value })}
						error={problems[`${at}.key`]}
					/>
					<Input
						label="Is"
						description="true, false or a variant"
						size="sm"
						value={condition.value}
						onChange={(event) => set({ value: event.target.value })}
						error={problems[`${at}.value`]}
					/>
				</>
			) : (
				<>
					{condition.type === "group" && (
						<Input
							label="Group type"
							description="Empty: the flag's own"
							size="sm"
							inputMode="numeric"
							value={condition.groupType}
							onChange={(event) => set({ groupType: event.target.value })}
							error={problems[`${at}.groupType`]}
						/>
					)}
					<Input
						label="Property"
						size="sm"
						placeholder="email"
						value={condition.key}
						onChange={(event) => set({ key: event.target.value })}
						error={problems[`${at}.key`]}
					/>
					<Choose
						label="Operator"
						value={condition.operator}
						choices={OPERATOR_CHOICES}
						onChange={(operator: Operator) => set({ operator })}
					/>
					{!unary && (
						<Input
							label="Value"
							description={
								condition.operator === "exact" || condition.operator === "is_not"
									? "Commas for any of several"
									: undefined
							}
							size="sm"
							value={condition.value}
							onChange={(event) => set({ value: event.target.value })}
							error={problems[`${at}.value`]}
						/>
					)}
				</>
			)}
			{condition.type !== "cohort" && (
				<Switch
					label="Not"
					checked={condition.negation}
					onCheckedChange={(negation) => set({ negation })}
				/>
			)}
			<Button
				size="sm"
				variant="ghost"
				icon={<TrashIcon />}
				aria-label="Take out the condition"
				onClick={onRemove}
			/>
		</Row>
	);
}

function VariantsForm({
	variants,
	returns,
	at,
	problems,
	onChange,
}: {
	variants: VariantDraft[];
	returns: Returns;
	at: string;
	problems: Problems;
	onChange: (variants: VariantDraft[]) => void;
}) {
	const setVariant = (i: number, variant: VariantDraft | null) => {
		const next = [...variants];
		if (variant === null) next.splice(i, 1);
		else next[i] = variant;
		onChange(next);
	};
	return (
		<Stack gap="xs">
			<Text variant="small" weight="medium">
				Variants, their weights adding up to 100
			</Text>
			{variants.map((variant, i) => (
				// oxlint-disable-next-line react/no-array-index-key
				<Row key={i} gap="xs" flexWrap alignItems="start">
					<Input
						label="Key"
						size="sm"
						value={variant.key}
						onChange={(event) => setVariant(i, { ...variant, key: event.target.value })}
						error={problems[`${at}.variants.${i}.key`]}
					/>
					<Input
						label="Weight, %"
						size="sm"
						inputMode="decimal"
						value={variant.weight}
						onChange={(event) => setVariant(i, { ...variant, weight: event.target.value })}
						error={problems[`${at}.variants.${i}.weight`]}
					/>
					<ValueInput
						label={returns === "string" ? "Value (its key if empty)" : "Value"}
						returns={returns}
						value={variant.value}
						onChange={(value) => setVariant(i, { ...variant, value })}
						error={problems[`${at}.variants.${i}.value`]}
					/>
					{variants.length > 2 && (
						<Button
							size="sm"
							variant="ghost"
							icon={<TrashIcon />}
							aria-label={`Take out ${variant.key || "the variant"}`}
							onClick={() => setVariant(i, null)}
						/>
					)}
				</Row>
			))}
			{problems[`${at}.variants`] && <Problem>{problems[`${at}.variants`]}</Problem>}
			{variants.length < 20 && (
				<Row>
					<Button
						size="sm"
						variant="ghost"
						icon={<PlusIcon />}
						onClick={() =>
							onChange([...variants, { key: `variant-${variants.length}`, weight: "0", value: "" }])
						}
					>
						Add a variant
					</Button>
				</Row>
			)}
		</Stack>
	);
}
