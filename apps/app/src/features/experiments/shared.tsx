/**
 * The project's shared metrics and holdouts (API.md §5.39): what many
 * experiments are measured by and hold out alike. A shared metric is one of
 * the question's four, linked by experiments and read as it is now, so a
 * change reaches each of them and a delete takes its links with it. A
 * holdout is a share of people kept out of every experiment whose rule
 * names it, the same people in each; a new share rewrites those rules, and
 * a delete clears them. Each is made, changed and deleted here where the
 * person may change experiments, a delete asked again first.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { PencilSimpleIcon, PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Card } from "../../components/cards.tsx";
import { Confirm } from "../../components/confirm.tsx";
import { FormPart } from "../../components/form-parts.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import {
	changeHoldout,
	changeSharedMetric,
	createHoldout,
	createSharedMetric,
	deleteHoldout,
	deleteSharedMetric,
	type Holdout,
	type HoldoutInput,
	mayChange,
	type SharedMetric,
	type SharedMetricInput,
} from "../../lib/api.ts";
import { eventNames, holdouts as holdoutsQuery, sharedMetrics } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Outcome } from "../changes/outcome.tsx";
import type { Problems } from "./draft.ts";
import { MetricForm } from "./metric-form.tsx";
import {
	type HoldoutDraft,
	holdoutDraftOf,
	holdoutOf,
	metricKindOf,
	type SharedMetricDraft,
	sharedMetricDraftOf,
	sharedMetricOf,
} from "./shared-draft.ts";

const UP = { href: "/experiments", label: "Experiments" };

export function Shared() {
	const may = mayChange("experiment:write");
	const [makingMetric, setMakingMetric] = useState(false);
	const [makingHoldout, setMakingHoldout] = useState(false);
	return (
		<>
			<PageHeader title="Shared metrics & holdouts" up={UP} />
			<PageBody>
				<Card
					title="Shared metrics"
					wide
					aside={
						may &&
						!makingMetric && (
							<Button
								size="sm"
								variant="secondary"
								icon={<PlusIcon />}
								onClick={() => setMakingMetric(true)}
							>
								New shared metric
							</Button>
						)
					}
				>
					<Stack gap="m">
						{may && makingMetric && (
							<FormPart>
								<SharedMetricForm onDone={() => setMakingMetric(false)} />
							</FormPart>
						)}
						<Asked fallback={<Placeholder height="list" />}>
							<SharedMetricList may={may} />
						</Asked>
					</Stack>
				</Card>
				<Card
					title="Holdouts"
					wide
					aside={
						may &&
						!makingHoldout && (
							<Button
								size="sm"
								variant="secondary"
								icon={<PlusIcon />}
								onClick={() => setMakingHoldout(true)}
							>
								New holdout
							</Button>
						)
					}
				>
					<Stack gap="m">
						{may && makingHoldout && (
							<FormPart>
								<HoldoutForm onDone={() => setMakingHoldout(false)} />
							</FormPart>
						)}
						<Asked fallback={<Placeholder height="list" />}>
							<HoldoutList may={may} />
						</Asked>
					</Stack>
				</Card>
			</PageBody>
		</>
	);
}

// ---------------------------------------------------------------------------
// Shared metrics.

function SharedMetricList({ may }: { may: boolean }) {
	const project = useProject();
	const { data } = useSuspenseQuery(sharedMetrics(project.id));
	const [editing, setEditing] = useState<number | null>(null);
	if (!data.length) {
		return (
			<Nothing
				title="No shared metrics yet"
				description="A metric many experiments measure alike: link it from an experiment's form as a goal or a guardrail."
			/>
		);
	}
	return (
		<Stack as="ul" gap="s">
			{data.map((metric) => (
				<Stack as="li" key={metric.id}>
					{editing === metric.id ? (
						<FormPart>
							<SharedMetricForm kept={metric} onDone={() => setEditing(null)} />
						</FormPart>
					) : (
						<FormPart>
							<Row gap="s" alignItems="center" justifyContent="between" flexWrap>
								<Stack gap="2xs" minWidth="0">
									<Text weight="medium">{metric.name}</Text>
									<Text variant="small" tone="muted" wrap="pretty">
										{[metricKindOf(metric.metric), metric.description].filter(Boolean).join(": ")}
									</Text>
								</Stack>
								{may && (
									<Row gap="xs">
										<Button
											size="sm"
											variant="secondary"
											icon={<PencilSimpleIcon />}
											onClick={() => setEditing(metric.id)}
										>
											Change it
										</Button>
										<DeleteSharedMetric metric={metric} />
									</Row>
								)}
							</Row>
						</FormPart>
					)}
				</Stack>
			))}
		</Stack>
	);
}

/** A shared metric made, or one changed: only what changed sent. */
function SharedMetricForm({ kept, onDone }: { kept?: SharedMetric; onDone: () => void }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data: named } = useQuery({ ...eventNames(project.id), retry: false });
	const events = named?.map((event) => event.name) ?? [];
	const [draft, setDraft] = useState<SharedMetricDraft>(() => sharedMetricDraftOf(kept));
	const [shown, setShown] = useState<Problems>({});
	const save = useMutation({
		mutationFn: (sent: Partial<SharedMetricInput>) =>
			kept
				? changeSharedMetric(project.id, kept.id, sent)
				: createSharedMetric(project.id, sent as SharedMetricInput),
		onSuccess: async () => {
			// Every experiment linking it reads it anew.
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: sharedMetrics(project.id).queryKey }),
				queryClient.invalidateQueries({ queryKey: ["experiments", project.id] }),
			]);
			onDone();
		},
	});
	const set = (change: Partial<SharedMetricDraft>) => setDraft({ ...draft, ...change });
	const submit = () => {
		const { sent, problems } = sharedMetricOf(draft, kept);
		setShown(problems);
		if (Object.keys(problems).length > 0) return;
		if (sent === null) onDone();
		else save.mutate(sent);
	};
	return (
		<Stack gap="m">
			<Row gap="s" flexWrap alignItems="start">
				<Input
					label="Name"
					size="sm"
					placeholder="Purchases"
					maxLength={400}
					value={draft.name}
					onChange={(event) => set({ name: event.target.value })}
					error={shown.name}
				/>
			</Row>
			<InputArea
				label="What it's for"
				size="sm"
				rows={2}
				maxLength={400}
				value={draft.description}
				onValueChange={(description) => set({ description })}
			/>
			{draft.metric ? (
				<MetricForm
					metric={draft.metric}
					events={events}
					at="metric"
					problems={shown}
					onChange={(metric) => set({ metric })}
				/>
			) : (
				<Text variant="small" tone="muted" wrap="pretty">
					Its metric is kept as it is: it says more than this form can, so change it with the API or
					an agent.
				</Text>
			)}
			{kept && (
				<Text variant="small" tone="muted" wrap="pretty">
					A change reaches every experiment linking it: a changed metric is counted anew.
				</Text>
			)}
			<Row gap="xs">
				<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onDone}>
					Cancel
				</Button>
				<Button size="sm" variant="primary" loading={save.isPending} onClick={submit}>
					{kept ? "Save the shared metric" : "Make the shared metric"}
				</Button>
			</Row>
			<Outcome error={save.error} />
		</Stack>
	);
}

/** Deleted once confirmed: every experiment linking it loses it. */
function DeleteSharedMetric({ metric }: { metric: SharedMetric }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [asking, setAsking] = useState(false);
	const remove = useMutation({
		mutationFn: () => deleteSharedMetric(project.id, metric.id),
		onSuccess: async () => {
			setAsking(false);
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: sharedMetrics(project.id).queryKey }),
				queryClient.invalidateQueries({ queryKey: ["experiments", project.id] }),
			]);
		},
	});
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
				Delete it
			</Button>
			<Confirm
				open={asking}
				onOpenChange={setAsking}
				title={`Delete ${metric.name}?`}
				description="Every experiment linking it loses it, and its results with it. This can't be undone."
				action="Delete the shared metric"
				pending={remove.isPending}
				error={remove.error}
				onConfirm={() => remove.mutate()}
			/>
		</>
	);
}

// ---------------------------------------------------------------------------
// Holdouts.

function HoldoutList({ may }: { may: boolean }) {
	const project = useProject();
	const { data } = useSuspenseQuery(holdoutsQuery(project.id));
	const [editing, setEditing] = useState<number | null>(null);
	if (!data.length) {
		return (
			<Nothing
				title="No holdouts yet"
				description="A share of people kept out of every experiment naming it, the same people in each: name one when making an experiment on a new flag."
			/>
		);
	}
	return (
		<Stack as="ul" gap="s">
			{data.map((holdout) => (
				<Stack as="li" key={holdout.id}>
					<FormPart>
						{editing === holdout.id ? (
							<HoldoutForm kept={holdout} onDone={() => setEditing(null)} />
						) : (
							<Row gap="s" alignItems="center" justifyContent="between" flexWrap>
								<Stack gap="2xs" minWidth="0">
									<Text weight="medium">{holdout.name}</Text>
									<Text variant="small" tone="muted" wrap="pretty">
										{[`${holdout.exclusion_percentage}% held out`, holdout.description]
											.filter(Boolean)
											.join(": ")}
									</Text>
								</Stack>
								{may && (
									<Row gap="xs">
										<Button
											size="sm"
											variant="secondary"
											icon={<PencilSimpleIcon />}
											onClick={() => setEditing(holdout.id)}
										>
											Change it
										</Button>
										<DeleteHoldout holdout={holdout} />
									</Row>
								)}
							</Row>
						)}
					</FormPart>
				</Stack>
			))}
		</Stack>
	);
}

/** A holdout made, or one changed: a new share rewrites every rule naming it. */
function HoldoutForm({ kept, onDone }: { kept?: Holdout; onDone: () => void }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState<HoldoutDraft>(() => holdoutDraftOf(kept));
	const [shown, setShown] = useState<Problems>({});
	const save = useMutation({
		mutationFn: (sent: Partial<HoldoutInput>) =>
			kept
				? changeHoldout(project.id, kept.id, sent)
				: createHoldout(project.id, sent as HoldoutInput),
		onSuccess: async () => {
			// Its experiments' flags hold out the new share.
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: holdoutsQuery(project.id).queryKey }),
				queryClient.invalidateQueries({ queryKey: ["experiments", project.id] }),
				queryClient.invalidateQueries({ queryKey: ["flags", project.id] }),
			]);
			onDone();
		},
	});
	const set = (change: Partial<HoldoutDraft>) => setDraft({ ...draft, ...change });
	const submit = () => {
		const { sent, problems } = holdoutOf(draft, kept);
		setShown(problems);
		if (Object.keys(problems).length > 0) return;
		if (sent === null) onDone();
		else save.mutate(sent);
	};
	return (
		<Stack gap="m">
			<Row gap="s" flexWrap alignItems="start">
				<Input
					label="Name"
					size="sm"
					placeholder="Long-term holdout"
					maxLength={400}
					value={draft.name}
					onChange={(event) => set({ name: event.target.value })}
					error={shown.name}
				/>
				<Input
					label="Held out, %"
					size="sm"
					inputMode="decimal"
					value={draft.share}
					onChange={(event) => set({ share: event.target.value })}
					error={shown.share}
				/>
			</Row>
			<InputArea
				label="What it's for"
				size="sm"
				rows={2}
				maxLength={400}
				value={draft.description}
				onValueChange={(description) => set({ description })}
			/>
			{kept && (
				<Text variant="small" tone="muted" wrap="pretty">
					A new share is held out of every experiment naming it at once, the same people in each.
				</Text>
			)}
			<Row gap="xs">
				<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onDone}>
					Cancel
				</Button>
				<Button size="sm" variant="primary" loading={save.isPending} onClick={submit}>
					{kept ? "Save the holdout" : "Make the holdout"}
				</Button>
			</Row>
			<Outcome error={save.error} />
		</Stack>
	);
}

/** Deleted once confirmed: every rule naming it holds no one out. */
function DeleteHoldout({ holdout }: { holdout: Holdout }) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [asking, setAsking] = useState(false);
	const remove = useMutation({
		mutationFn: () => deleteHoldout(project.id, holdout.id),
		onSuccess: async () => {
			setAsking(false);
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: holdoutsQuery(project.id).queryKey }),
				queryClient.invalidateQueries({ queryKey: ["experiments", project.id] }),
				queryClient.invalidateQueries({ queryKey: ["flags", project.id] }),
			]);
		},
	});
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
				Delete it
			</Button>
			<Confirm
				open={asking}
				onOpenChange={setAsking}
				title={`Delete ${holdout.name}?`}
				description={`The ${holdout.exclusion_percentage}% it holds out join every experiment naming it from now on. This can't be undone.`}
				action="Delete the holdout"
				pending={remove.isPending}
				error={remove.error}
				onConfirm={() => remove.mutate()}
			/>
		</>
	);
}
