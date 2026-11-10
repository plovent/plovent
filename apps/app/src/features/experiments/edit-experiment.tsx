/**
 * An experiment changed after it's made, from its page (`edit.ts`): what the
 * API takes at its stage, a refusal said in its words; and the experiment
 * copied as a draft, made a draft again once launched, or deleted, each
 * asked again first where it can't be undone here. Each is held to the
 * project's agent policy, as its lifecycle is, so it may wait for approval.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { ArrowCounterClockwiseIcon, CopyIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Confirm } from "../../components/confirm.tsx";
import { FormPart } from "../../components/form-parts.tsx";
import { NameDialog } from "../../components/name-form.tsx";
import {
	changeExperiment,
	duplicateExperiment,
	type Experiment,
	isApprovalAsked,
	resetExperiment,
} from "../../lib/api.ts";
import { eventNames, experiment as experimentQuery } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { Outcome } from "../changes/outcome.tsx";
import type { Problems } from "./draft.ts";
import { changeOf, type ExperimentEditDraft, editOf, type MetricSlot, newSlot } from "./edit.ts";
import { MetricForm } from "./metric-form.tsx";
import { COOKIELESS, Variants } from "./new-experiment.tsx";

const CONFLICT =
	"Someone changed this experiment since you opened it: cancel to see it as it is now, then change it again.";

/** The experiment changed: only what changed is sent, as it was when the page read it. */
export function EditExperiment({
	experiment,
	onDone,
	onChanged,
}: {
	experiment: Experiment;
	onDone: () => void;
	onChanged: () => Promise<unknown>;
}) {
	const project = useProject();
	const { data: named } = useQuery({ ...eventNames(project.id), retry: false });
	const events = named?.map((event) => event.name) ?? [];
	const [edit, setEdit] = useState<ExperimentEditDraft>(() => editOf(experiment));
	const [shown, setShown] = useState<Problems>({});
	const save = useMutation({
		mutationFn: (change: NonNullable<ReturnType<typeof changeOf>["change"]>) =>
			changeExperiment(project.id, experiment.id, change),
		onSettled: onChanged,
		onSuccess: (answer) => {
			if (!isApprovalAsked(answer)) onDone();
		},
	});
	const set = (change: Partial<ExperimentEditDraft>) => setEdit({ ...edit, ...change });
	const submit = () => {
		const { change, problems } = changeOf(edit, experiment);
		setShown(problems);
		if (Object.keys(problems).length > 0) return;
		if (change === null) onDone();
		else save.mutate(change);
	};
	const launched = experiment.status !== "draft";
	return (
		<Stack gap="l">
			<Input
				label="Name"
				size="sm"
				maxLength={400}
				value={edit.name}
				onChange={(event) => set({ name: event.target.value })}
				error={shown.name}
			/>
			<InputArea
				label="What it tests"
				size="sm"
				rows={2}
				value={edit.description}
				onValueChange={(description) => set({ description })}
			/>
			{(edit.variants || edit.rollout !== null) && (
				<Stack gap="s">
					<Text weight="medium">Its split</Text>
					{edit.rollout !== null && (
						<Row>
							<Input
								label="Of the traffic, %"
								description="Widened later by the ladder"
								size="sm"
								inputMode="decimal"
								value={edit.rollout}
								onChange={(event) => set({ rollout: event.target.value })}
								error={shown.rollout}
							/>
						</Row>
					)}
					{edit.variants && (
						<Variants
							variants={edit.variants}
							problems={shown}
							onChange={(variants) => set({ variants })}
						/>
					)}
				</Stack>
			)}
			{launched && (
				<Text variant="small" tone="muted" wrap="pretty">
					It's launched, so its variants and their shares stay as they are; widen or narrow it from
					Run it. A metric changed is counted anew: its days so far are asked again.
				</Text>
			)}
			<Stack gap="s">
				<Text weight="medium">Its goal</Text>
				<Metrics
					slots={edit.primary}
					at="primary"
					events={events}
					problems={shown}
					adding="Add a goal metric"
					onChange={(primary) => set({ primary })}
				/>
			</Stack>
			<Stack gap="s">
				<Text weight="medium">What must not get worse</Text>
				<Metrics
					slots={edit.secondary}
					at="secondary"
					events={events}
					problems={shown}
					adding="Add a guardrail metric"
					onChange={(secondary) => set({ secondary })}
				/>
			</Stack>
			<Row gap="s" flexWrap alignItems="start">
				<Input
					label="Smallest change worth seeing, %"
					size="sm"
					inputMode="decimal"
					value={edit.effect}
					onChange={(event) => set({ effect: event.target.value })}
					error={shown.effect}
				/>
				<Input
					label="At most, days"
					size="sm"
					inputMode="numeric"
					value={edit.maxDays}
					onChange={(event) => set({ maxDays: event.target.value })}
					error={shown.maxDays}
				/>
				<Select
					label="Visitors without consent"
					size="sm"
					value={edit.cookieless}
					onValueChange={(next) => {
						if (next === "control" || next === "visit_days") set({ cookieless: next });
					}}
					items={COOKIELESS.map((one) => ({ value: one.value, label: one.label }))}
				>
					{COOKIELESS.map((one) => (
						<Select.Option key={one.value} value={one.value}>
							{one.label}
						</Select.Option>
					))}
				</Select>
			</Row>
			{Object.keys(shown).length > 0 && (
				<Text variant="small" tone="muted">
					Some fields need a look: each says what's wrong.
				</Text>
			)}
			<Row gap="xs">
				<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onDone}>
					Cancel
				</Button>
				<Button size="sm" variant="primary" loading={save.isPending} onClick={submit}>
					Save the experiment
				</Button>
			</Row>
			<Outcome data={save.data} error={save.error} conflict={CONFLICT} />
		</Stack>
	);
}

/** Its metrics of one kind: each the form can say, changed in place; the rest kept as they are. */
function Metrics({
	slots,
	at,
	events,
	problems,
	adding,
	onChange,
}: {
	slots: MetricSlot[];
	at: string;
	events: readonly string[];
	problems: Problems;
	adding: string;
	onChange: (slots: MetricSlot[]) => void;
}) {
	return (
		<Stack gap="m">
			{slots.map((slot, i) => (
				<FormPart key={slot.uuid || `new-${i}`}>
					<Stack gap="s">
						{slot.draft ? (
							<MetricForm
								metric={slot.draft}
								events={events}
								at={`${at}.${i}`}
								problems={problems}
								onChange={(draft) =>
									onChange(slots.map((one, j) => (j === i ? { ...slot, draft } : one)))
								}
							/>
						) : (
							<Stack gap="2xs">
								<Text weight="medium">{slot.name}</Text>
								<Text variant="small" tone="muted" wrap="pretty">
									Kept as it is: it says more than this form can, so change it with the API or an
									agent.
								</Text>
							</Stack>
						)}
						<Row>
							<Button
								size="sm"
								variant="ghost"
								onClick={() => onChange(slots.filter((_, j) => j !== i))}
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
					onClick={() => onChange([...slots, newSlot(at === "primary" ? "funnel" : "mean")])}
				>
					{adding}
				</Button>
			</Row>
		</Stack>
	);
}

/**
 * What else is done to it: copied as a draft; made a draft again once
 * launched, its results starting over; or deleted.
 */
export function ExperimentActions({
	experiment,
	onChanged,
}: {
	experiment: Experiment;
	onChanged: () => Promise<unknown>;
}) {
	return (
		<Row gap="xs" flexWrap alignItems="center">
			<Duplicate experiment={experiment} />
			{experiment.status !== "draft" && <Reset experiment={experiment} onChanged={onChanged} />}
			<Delete experiment={experiment} />
		</Row>
	);
}

/** A draft copy, on the same flag, with its metrics and settings: opened once made. */
function Duplicate({ experiment }: { experiment: Experiment }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [naming, setNaming] = useState(false);
	const [name, setName] = useState("");
	const copy = useMutation({
		mutationFn: (named: string) => duplicateExperiment(project.id, experiment.id, { name: named }),
		onSuccess: async (answer) => {
			setNaming(false);
			if (isApprovalAsked(answer)) return;
			await queryClient.invalidateQueries({ queryKey: ["experiments", project.id], exact: true });
			await navigate({
				to: "/experiments/$id",
				params: { id: String(answer.id) },
				search: (previous) => previous,
			});
		},
	});
	return (
		<>
			<Button
				size="sm"
				variant="secondary"
				icon={<CopyIcon />}
				onClick={() => {
					setName(`${experiment.name} (Copy)`);
					copy.reset();
					setNaming(true);
				}}
			>
				Copy it
			</Button>
			<NameDialog
				open={naming}
				onOpenChange={setNaming}
				title="Copy the experiment"
				description={`The copy is a draft on the same flag, ${experiment.feature_flag_key}, with the same metrics and settings: launching or ending either moves the flag for both.`}
				value={name}
				onChange={setName}
				onSubmit={() => copy.mutate(name.trim())}
				pending={copy.isPending}
				error={copy.error}
			/>
			{copy.isSuccess && isApprovalAsked(copy.data) && <Approval asked={copy.data} />}
		</>
	);
}

/** Made a draft again: its dates, conclusion and the split it launched with gone, its flag as it is. */
function Reset({
	experiment,
	onChanged,
}: {
	experiment: Experiment;
	onChanged: () => Promise<unknown>;
}) {
	const project = useProject();
	const [asking, setAsking] = useState(false);
	const reset = useMutation({
		mutationFn: () => resetExperiment(project.id, experiment.id),
		onSuccess: (answer) => {
			if (!isApprovalAsked(answer)) setAsking(false);
		},
		onSettled: onChanged,
	});
	return (
		<>
			<Button
				size="sm"
				variant="secondary"
				icon={<ArrowCounterClockwiseIcon />}
				onClick={() => {
					reset.reset();
					setAsking(true);
				}}
			>
				Make it a draft again
			</Button>
			<Confirm
				open={asking}
				onOpenChange={setAsking}
				title={`Make ${experiment.name} a draft again?`}
				description="Its start, end and conclusion are cleared, and its results start over at its next launch. Its flag stays as it is now."
				notice={
					reset.isSuccess && isApprovalAsked(reset.data) ? <Approval asked={reset.data} /> : null
				}
				action="Make it a draft"
				pending={reset.isPending}
				error={reset.error}
				onConfirm={() => reset.mutate()}
			/>
		</>
	);
}

/** Deleted, once confirmed (`deleted: true`; the API can restore it): the list is where it lands. */
function Delete({ experiment }: { experiment: Experiment }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [asking, setAsking] = useState(false);
	const remove = useMutation({
		mutationFn: () =>
			changeExperiment(project.id, experiment.id, { deleted: true, version: experiment.version }),
		onSuccess: async (answer) => {
			if (isApprovalAsked(answer)) return;
			setAsking(false);
			queryClient.removeQueries({ queryKey: experimentQuery(project.id, experiment.id).queryKey });
			await queryClient.invalidateQueries({ queryKey: ["experiments", project.id], exact: true });
			await navigate({ to: "/experiments", search: (previous) => previous });
		},
	});
	const running = experiment.status === "running" || experiment.status === "paused";
	return (
		<>
			<Button
				size="sm"
				variant="secondary-destructive"
				icon={<TrashIcon />}
				onClick={() => {
					remove.reset();
					setAsking(true);
				}}
			>
				Delete the experiment
			</Button>
			<Confirm
				open={asking}
				onOpenChange={setAsking}
				title={`Delete ${experiment.name}?`}
				description={
					running
						? `It's still running: its flag, ${experiment.feature_flag_key}, stays as it is, splitting people, though nothing here reads its results. End it first to keep its verdict.`
						: `Its flag, ${experiment.feature_flag_key}, stays as it is. The API can bring it back.`
				}
				notice={
					remove.isSuccess && isApprovalAsked(remove.data) ? <Approval asked={remove.data} /> : null
				}
				action="Delete the experiment"
				pending={remove.isPending}
				error={remove.error}
				onConfirm={() => remove.mutate()}
			/>
		</>
	);
}
