/**
 * An experiment changed after it's made, from its page (`edit.ts`): what the
 * API takes at its stage, a refusal said in its words; and the experiment
 * copied as a draft, on its flag or another, made a draft again once
 * launched, archived once ended and brought back, or deleted, each asked
 * again first where it can't be undone here. Each is held to the
 * project's agent policy, as its lifecycle is, so it may wait for approval.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import {
	ArchiveIcon,
	ArrowCounterClockwiseIcon,
	ArrowUUpLeftIcon,
	CopyIcon,
	PlusIcon,
	TrashIcon,
} from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Mono } from "../../components/cards.tsx";
import { Confirm } from "../../components/confirm.tsx";
import { FormPart } from "../../components/form-parts.tsx";
import { NameDialog } from "../../components/name-form.tsx";
import {
	archiveExperiment,
	changeExperiment,
	duplicateExperiment,
	type Experiment,
	isApprovalAsked,
	mayChange,
	resetExperiment,
	unarchiveExperiment,
} from "../../lib/api.ts";
import {
	eventNames,
	experiment as experimentQuery,
	flags as flagsQuery,
} from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { Outcome } from "../changes/outcome.tsx";
import type { Rule } from "../flags/rules.ts";
import type { Problems } from "./draft.ts";
import {
	changeOf,
	type ExperimentEditDraft,
	editOf,
	type MetricSlot,
	newSlot,
	type StatsDraft,
} from "./edit.ts";
import { HoldoutPicker, SharedLinks } from "./links.tsx";
import { MetricForm } from "./metric-form.tsx";
import { COOKIELESS, Variants } from "./new-experiment.tsx";

const CONFLICT =
	"Someone changed this experiment since you opened it: start again from it as it is now, then change it again.";

/**
 * The experiment changed: only what changed is sent, as it was when the form
 * read it. The form keeps that experiment with its draft, so what changed is
 * told against it and sent with its version however often the page reads the
 * experiment again (after a refusal, a pause, an approval): a change since is
 * a conflict, never another's change sent back as it was. The form says when
 * the experiment changed under it, and starts again from it where asked.
 */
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
	// The experiment the draft was made from: the page's own is newer once it reads it again.
	const [start, setStart] = useState(experiment);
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
		const { change, problems } = changeOf(edit, start);
		setShown(problems);
		if (Object.keys(problems).length > 0) return;
		if (change === null) onDone();
		else save.mutate(change);
	};
	const startAgain = () => {
		setStart(experiment);
		setEdit(editOf(experiment));
		setShown({});
		save.reset();
	};
	const launched = start.status !== "draft";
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
			<Stack gap="s">
				<Text weight="medium">Shared metrics</Text>
				<SharedLinks links={edit.links} onChange={(links) => set({ links })} />
			</Stack>
			{edit.holdout !== null && (
				<Row>
					<HoldoutPicker value={edit.holdout} onChange={(holdout) => set({ holdout })} />
				</Row>
			)}
			<Stats
				stats={edit.stats}
				variants={start.variants.map((variant) => variant.key)}
				problems={shown}
				onChange={(stats) => set({ stats })}
			/>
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
						if (next === "control" || next === "visit_days" || next === "visits")
							set({ cookieless: next });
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
			{experiment.version !== start.version && (
				<Banner
					variant="alert"
					title="It changed since you opened this"
					description="Saving this is refused rather than undoing that change. Start again from the experiment as it is now: what you changed here is lost."
					action={<Banner.Action onClick={startAgain}>Start again</Banner.Action>}
				/>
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

const METHODS = [
	{ value: "bayesian", label: "Bayesian: the chance each variant wins" },
	{ value: "frequentist", label: "Frequentist: p-values" },
] as const;

const DIFFERENCES = [
	{ value: "relative", label: "Relative to the baseline, %" },
	{ value: "absolute", label: "Absolute" },
] as const;

const DEFAULT_BASELINE = "default";

/**
 * How its results are worked out: a change restates every day so far, as
 * its points keep sums, not statistics. CUPED of a metric it can't adjust
 * is refused by the API, in its words.
 */
function Stats({
	stats,
	variants,
	problems,
	onChange,
}: {
	stats: StatsDraft;
	variants: readonly string[];
	problems: Problems;
	onChange: (stats: StatsDraft) => void;
}) {
	const set = (change: Partial<StatsDraft>) => onChange({ ...stats, ...change });
	// The API's own: `control` where there is one, else the first.
	const first = variants.includes("control") ? "control" : (variants[0] ?? "");
	const baselines = [
		{ value: DEFAULT_BASELINE, label: first },
		...variants.filter((key) => key !== first).map((key) => ({ value: key, label: key })),
	];
	return (
		<Stack gap="s">
			<Text weight="medium">How its results are worked out</Text>
			<Row gap="s" flexWrap alignItems="start">
				<Select
					label="Method"
					size="sm"
					value={stats.method}
					onValueChange={(next) => {
						if (next === "bayesian" || next === "frequentist") set({ method: next });
					}}
					items={METHODS.map((one) => ({ value: one.value, label: one.label }))}
				>
					{METHODS.map((one) => (
						<Select.Option key={one.value} value={one.value}>
							{one.label}
						</Select.Option>
					))}
				</Select>
				{stats.method === "bayesian" ? (
					<Input
						label="Credible interval, %"
						size="sm"
						inputMode="decimal"
						value={stats.ciLevel}
						onChange={(event) => set({ ciLevel: event.target.value })}
						error={problems.ciLevel}
					/>
				) : (
					<Input
						label="Significance level, alpha"
						size="sm"
						inputMode="decimal"
						value={stats.alpha}
						onChange={(event) => set({ alpha: event.target.value })}
						error={problems.alpha}
					/>
				)}
				<Select
					label="Lift"
					size="sm"
					value={stats.difference}
					onValueChange={(next) => {
						if (next === "relative" || next === "absolute") set({ difference: next });
					}}
					items={DIFFERENCES.map((one) => ({ value: one.value, label: one.label }))}
				>
					{DIFFERENCES.map((one) => (
						<Select.Option key={one.value} value={one.value}>
							{one.label}
						</Select.Option>
					))}
				</Select>
				{variants.length > 0 && (
					<Select
						label="Against"
						size="sm"
						value={!stats.baseline || stats.baseline === first ? DEFAULT_BASELINE : stats.baseline}
						onValueChange={(next) => {
							if (typeof next === "string")
								set({ baseline: next === DEFAULT_BASELINE ? "" : next });
						}}
						items={baselines}
					>
						{baselines.map((one) => (
							<Select.Option key={one.value} value={one.value}>
								{one.label}
							</Select.Option>
						))}
					</Select>
				)}
			</Row>
			<Row gap="s" flexWrap alignItems="start">
				{stats.method === "frequentist" && (
					<Checkbox
						label="Sequential: valid however often it's looked at"
						checked={stats.sequential}
						onCheckedChange={(checked) => set({ sequential: checked })}
					/>
				)}
				<Checkbox
					label="CUPED: less noise, from each one's metric before they saw it"
					checked={stats.cuped}
					onCheckedChange={(checked) => set({ cuped: checked })}
				/>
				{stats.cuped && (
					<Input
						label="Days before, for CUPED"
						size="sm"
						inputMode="numeric"
						value={stats.cupedDays}
						onChange={(event) => set({ cupedDays: event.target.value })}
						error={problems.cupedDays}
					/>
				)}
			</Row>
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
 * launched, its results starting over; archived once ended, or brought
 * back; or deleted.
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
			{experiment.archived ? (
				<Unarchive experiment={experiment} onChanged={onChanged} />
			) : (
				// The API archives one ended, and nothing else.
				experiment.status === "stopped" && <Archive experiment={experiment} onChanged={onChanged} />
			)}
			<Delete experiment={experiment} />
		</Row>
	);
}

/** Where the copy splits people: its source's rule, another flag's, or a new flag it makes. */
const SAME = "same";
const NEW = "new";

/** Whether a flag has a split a copy can adopt: an experiment rule. */
const splits = (flag: { filters: { rules: unknown } }) =>
	(flag.filters.rules as Rule[]).some((rule) => rule.rule_type === "experiment");

/**
 * A draft copy, with its metrics and settings: on the same flag, one of the
 * project's whose split it adopts as it is, or a new one made with its
 * split (`feature_flag_key`); opened once made.
 */
function Duplicate({ experiment }: { experiment: Experiment }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [naming, setNaming] = useState(false);
	const [name, setName] = useState("");
	const [onto, setOnto] = useState(SAME);
	const [key, setKey] = useState("");
	const { data: listed } = useQuery({
		...flagsQuery(project.id),
		enabled: naming && !experiment.external,
		retry: false,
	});
	const others = (listed ?? []).filter(
		(flag) => flag.key !== experiment.feature_flag_key && splits(flag),
	);
	const flagKey = onto === SAME ? undefined : onto === NEW ? key.trim() : onto;
	const copy = useMutation({
		mutationFn: (named: string) =>
			duplicateExperiment(project.id, experiment.id, {
				name: named,
				...(flagKey ? { feature_flag_key: flagKey } : {}),
			}),
		onSuccess: async (answer) => {
			setNaming(false);
			if (isApprovalAsked(answer)) return;
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: ["experiments", project.id], exact: true }),
				// A new flag may have been made for it.
				queryClient.invalidateQueries({ queryKey: ["flags", project.id], exact: true }),
			]);
			await navigate({
				to: "/experiments/$id",
				params: { id: String(answer.id) },
				search: (previous) => previous,
			});
		},
	});
	const [problem, setProblem] = useState<string>();
	const choices = [
		{ value: SAME, label: `The same flag, ${experiment.feature_flag_key}` },
		...others.map((flag) => ({ value: flag.key, label: flag.key })),
		{ value: NEW, label: "A new flag it makes" },
	];
	const description =
		onto === SAME
			? `The copy is a draft on the same flag, ${experiment.feature_flag_key}, with the same metrics and settings: launching or ending either moves the flag for both.`
			: onto === NEW
				? "The copy is a draft on a new flag, made off with the same split, metrics and settings."
				: `The copy is a draft on ${onto}, its split adopted as it is, with the same metrics and settings.`;
	return (
		<>
			<Button
				size="sm"
				variant="secondary"
				icon={<CopyIcon />}
				onClick={() => {
					setName(`${experiment.name} (Copy)`);
					setOnto(SAME);
					setKey(`${experiment.feature_flag_key}-copy`);
					setProblem(undefined);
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
				description={description}
				value={name}
				onChange={setName}
				onSubmit={() => {
					if (onto === NEW && !FLAG_KEY.test(key.trim())) {
						setProblem("Letters, digits, _ and -");
						return;
					}
					copy.mutate(name.trim());
				}}
				pending={copy.isPending}
				error={copy.error}
			>
				{/* Another service's flag is split there: its copy stays on it. */}
				{!experiment.external && (
					<Select
						label="Its flag"
						value={onto}
						onValueChange={(next) => {
							if (typeof next === "string") {
								setOnto(next);
								copy.reset();
							}
						}}
						items={choices}
					>
						{choices.map((choice) => (
							<Select.Option key={choice.value} value={choice.value}>
								{choice.value === SAME || choice.value === NEW ? (
									choice.label
								) : (
									<Mono>{choice.label}</Mono>
								)}
							</Select.Option>
						))}
					</Select>
				)}
				{onto === NEW && (
					<Input
						label="Its key"
						value={key}
						maxLength={400}
						onChange={(event) => {
							setKey(event.target.value);
							setProblem(undefined);
						}}
						error={problem}
					/>
				)}
			</NameDialog>
			{copy.isSuccess && isApprovalAsked(copy.data) && <Approval asked={copy.data} />}
		</>
	);
}

/** A flag's key, as the API takes one (`local` aside, the API's to refuse). */
const FLAG_KEY = /^[A-Za-z0-9_-]{1,400}$/;

/**
 * Archived, once ended: out of the list, kept as it is; with its flag
 * turned off too where asked and the person may change flags, unless
 * another live experiment reads it.
 */
function Archive({
	experiment,
	onChanged,
}: {
	experiment: Experiment;
	onChanged: () => Promise<unknown>;
}) {
	const project = useProject();
	const [asking, setAsking] = useState(false);
	const [flagOff, setFlagOff] = useState(false);
	const archive = useMutation({
		mutationFn: () =>
			archiveExperiment(project.id, experiment.id, flagOff ? { disable_feature_flag: true } : {}),
		onSuccess: (answer) => {
			if (!isApprovalAsked(answer)) setAsking(false);
		},
		onSettled: onChanged,
	});
	const flagOn = (experiment.feature_flag as { active?: boolean } | null)?.active === true;
	return (
		<>
			<Button
				size="sm"
				variant="secondary"
				icon={<ArchiveIcon />}
				onClick={() => {
					archive.reset();
					setFlagOff(false);
					setAsking(true);
				}}
			>
				Archive it
			</Button>
			<Confirm
				open={asking}
				onOpenChange={setAsking}
				title={`Archive ${experiment.name}?`}
				description="It leaves the list of experiments, its results and verdict kept: find it under Archived, and bring it back from there."
				notice={
					<>
						{flagOn && !experiment.external && mayChange("feature_flag:write") && (
							<Checkbox
								label={`Turn its flag, ${experiment.feature_flag_key}, off too, unless another experiment reads it`}
								checked={flagOff}
								onCheckedChange={(checked) => setFlagOff(checked)}
							/>
						)}
						{archive.isSuccess && isApprovalAsked(archive.data) && (
							<Approval asked={archive.data} />
						)}
					</>
				}
				action="Archive it"
				pending={archive.isPending}
				error={archive.error}
				onConfirm={() => archive.mutate()}
			/>
		</>
	);
}

/** Brought back from the archive, to the list. */
function Unarchive({
	experiment,
	onChanged,
}: {
	experiment: Experiment;
	onChanged: () => Promise<unknown>;
}) {
	const project = useProject();
	const restore = useMutation({
		mutationFn: () => unarchiveExperiment(project.id, experiment.id),
		onSettled: onChanged,
	});
	return (
		<>
			<Button
				size="sm"
				variant="secondary"
				icon={<ArrowUUpLeftIcon />}
				loading={restore.isPending}
				onClick={() => restore.mutate()}
			>
				Bring it back
			</Button>
			<Outcome data={restore.data} error={restore.error} />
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
