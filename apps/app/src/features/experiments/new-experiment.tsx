/**
 * A new experiment, as the `running-measured-changes` skill makes one: the
 * estimate first — whether it can conclude on the site's traffic, or a
 * guarded rollout should ship the change instead — then the experiment, a
 * draft, which launches from its own page. Its flag is one it makes, one of
 * the project's whose split it adopts, or another service's such as
 * Cloudflare Flagship's, with its variants and their shares. Its goal is its
 * primary metric; what must not get worse, its secondary metrics, which
 * guard each widening; the project's shared metrics it links, either; and,
 * on a flag it makes, the holdout its rule names.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { PlusIcon, TrashIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import {
	createExperiment,
	estimateExperiment,
	type FlagObject,
	isApprovalAsked,
} from "../../lib/api.ts";
import { eventNames, flags as flagsQuery, writes } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { Placeholder } from "../../components/states.tsx";
import { Mono } from "../../components/cards.tsx";
import { Problem, SearchLink } from "../../components/form-parts.tsx";
import { Outcome, Refused } from "../changes/outcome.tsx";
import type { Rule } from "../flags/rules.ts";
import {
	estimateOf,
	evenShares,
	type ExperimentDraft,
	experimentOf,
	type FlagMode,
	newExperiment,
	newMetric,
	type Problems,
} from "./draft.ts";
import { EstimateShown } from "./estimate.tsx";
import { HoldoutPicker, SharedLinks } from "./links.tsx";
import { MetricForm, SecondaryMetrics } from "./metric-form.tsx";

const MODES: ReadonlyArray<{ value: FlagMode; label: string }> = [
	{ value: "new", label: "A new flag it makes" },
	{ value: "existing", label: "One of the project's flags, split already" },
	{ value: "external", label: "Another service's, such as Cloudflare Flagship" },
];

export const COOKIELESS = [
	{
		value: "visits",
		label: "Split each visit where the law allows (UK, FR, NL, CH), else the control",
	},
	{ value: "control", label: "Show them the control, count none" },
	{ value: "visit_days", label: "Split them by visit day, count each day" },
] as const;

/** Whether a flag has a split an experiment can adopt: an experiment rule. */
const splits = (flag: FlagObject) =>
	(flag.filters.rules as Rule[]).some((rule) => rule.rule_type === "experiment");

/** The form as the URL opens it: from a flag's page, on that flag, or one beside it. */
function startOf(flag: string | undefined, found: FlagObject | undefined, rollout: number) {
	const draft = newExperiment(rollout);
	if (!flag) return draft;
	if (found && splits(found)) return { ...draft, flagMode: "existing" as const, flagKey: flag };
	return { ...draft, flagKey: `${flag}-test`, name: found?.name ? `${found.name} test` : "" };
}

export function NewExperiment({
	flag,
	onClose,
}: {
	flag?: string | undefined;
	onClose: () => void;
}) {
	const project = useProject();
	const { data: listed, isPending: listing } = useQuery({
		...flagsQuery(project.id),
		retry: false,
	});
	const { data: held, isPending: reading } = useQuery({ ...writes(project.id), retry: false });
	const { data: named } = useQuery({ ...eventNames(project.id), retry: false });
	// It starts from the flag it's opened on and the project's first rung, once they're read.
	if (listing || reading) return <Placeholder height="list" />;
	return (
		<NewExperimentForm
			start={startOf(
				flag,
				listed?.find((one) => one.key === flag),
				held?.rollout?.ladder[0] ?? 100,
			)}
			from={flag}
			flags={listed ?? []}
			events={named?.map((event) => event.name) ?? []}
			onClose={onClose}
		/>
	);
}

function NewExperimentForm({
	start,
	from,
	flags,
	events,
	onClose,
}: {
	start: ExperimentDraft;
	from: string | undefined;
	flags: FlagObject[];
	events: readonly string[];
	onClose: () => void;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [draft, setDraft] = useState<ExperimentDraft>(start);
	const [shown, setShown] = useState<Problems>({});
	const estimate = useMutation({
		mutationFn: (asked: ReturnType<typeof estimateOf>["asked"]) =>
			estimateExperiment(project.id, asked),
	});
	const make = useMutation({
		mutationFn: (experiment: ReturnType<typeof experimentOf>["experiment"]) =>
			createExperiment(project.id, experiment),
		onSuccess: async (answer) => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: ["experiments", project.id], exact: true }),
				queryClient.invalidateQueries({ queryKey: ["flags", project.id], exact: true }),
			]);
			if (isApprovalAsked(answer)) return;
			await navigate({
				to: "/experiments/$id",
				params: { id: String(answer.id) },
				search: (previous) => ({ ...previous, new: undefined, flag: undefined }),
			});
		},
	});
	// A change to what's asked makes the estimate an old one: asked again before it's made.
	const set = (change: Partial<ExperimentDraft>) => {
		setDraft({ ...draft, ...change });
		estimate.reset();
	};
	const ask = () => {
		const { asked, problems } = estimateOf(draft);
		setShown(problems);
		if (Object.keys(problems).length === 0) estimate.mutate(asked);
	};
	const submit = () => {
		const { experiment, problems } = experimentOf(draft);
		setShown(problems);
		if (Object.keys(problems).length === 0) make.mutate(experiment);
	};
	const answered = estimate.data?.estimate ?? null;
	const split = flags.filter(splits);
	const fromPlain =
		from !== undefined && draft.flagMode === "new" && draft.flagKey === `${from}-test`;
	return (
		<Stack gap="l">
			<Row gap="s" flexWrap alignItems="start">
				<Input
					label="Name"
					size="sm"
					placeholder="Checkout v2"
					maxLength={400}
					value={draft.name}
					onChange={(event) => set({ name: event.target.value })}
					error={shown.name}
				/>
			</Row>
			<InputArea
				label="What it tests"
				size="sm"
				rows={2}
				placeholder="The one-page checkout gets more people to pay."
				value={draft.description}
				onValueChange={(description) => set({ description })}
			/>
			<Stack gap="s">
				<Text weight="medium">Its flag</Text>
				<Row gap="s" flexWrap alignItems="start">
					<Select
						label="Splits people"
						size="sm"
						value={draft.flagMode}
						onValueChange={(next) => {
							const mode = MODES.find((one) => one.value === next)?.value;
							if (mode)
								set({
									flagMode: mode,
									flagKey: mode === "existing" ? (split[0]?.key ?? "") : draft.flagKey,
								});
						}}
						items={MODES.map((mode) => ({ value: mode.value, label: mode.label }))}
					>
						{MODES.map((mode) => (
							<Select.Option key={mode.value} value={mode.value}>
								{mode.label}
							</Select.Option>
						))}
					</Select>
					{draft.flagMode === "existing" ? (
						split.length === 0 ? (
							<Text variant="small" tone="muted" wrap="pretty">
								No flag of the project's has a split yet: make a new one.
							</Text>
						) : (
							<Select
								label="Flag"
								size="sm"
								value={draft.flagKey}
								onValueChange={(next) => {
									if (typeof next === "string") set({ flagKey: next });
								}}
								items={split.map((one) => ({ value: one.key, label: one.key }))}
							>
								{split.map((one) => (
									<Select.Option key={one.key} value={one.key}>
										<Mono>{one.key}</Mono>
									</Select.Option>
								))}
							</Select>
						)
					) : (
						<Input
							label={draft.flagMode === "external" ? "Its key there" : "Key"}
							size="sm"
							placeholder="checkout-v2-test"
							value={draft.flagKey}
							onChange={(event) => set({ flagKey: event.target.value })}
							error={shown.flagKey}
						/>
					)}
					{draft.flagMode === "new" && (
						<Input
							label="Of the traffic, %"
							description="Widened later by the ladder"
							size="sm"
							inputMode="decimal"
							value={draft.rollout}
							onChange={(event) => set({ rollout: event.target.value })}
							error={shown.rollout}
						/>
					)}
				</Row>
				{fromPlain && (
					<Text variant="small" tone="muted" wrap="pretty">
						<code>{from}</code> has no split, so the experiment makes its own flag: read{" "}
						<code>{draft.flagKey}</code> where the change is shown.
					</Text>
				)}
				{draft.flagMode === "external" && (
					<Text variant="small" tone="muted" wrap="pretty">
						Its evaluations reach Plovent through <code>@plovent/openfeature</code>. Widening and
						rolling it back happen there; here, its results and verdict.
					</Text>
				)}
				{draft.flagMode !== "existing" && (
					<Variants
						variants={draft.variants}
						problems={shown}
						onChange={(variants) => set({ variants })}
					/>
				)}
			</Stack>
			<Stack gap="s">
				<Text weight="medium">Its goal</Text>
				<MetricForm
					metric={draft.primary}
					events={events}
					at="primary"
					problems={shown}
					onChange={(primary) => set({ primary })}
				/>
			</Stack>
			<Stack gap="s">
				<Text weight="medium">What must not get worse</Text>
				<Text variant="small" tone="muted" wrap="pretty">
					Each is a guardrail: a variant significantly worse on one pauses it while it widens.
					Exceptions per person guard it too, unless the project says otherwise.
				</Text>
				<SecondaryMetrics
					metrics={draft.secondary}
					events={events}
					problems={shown}
					make={() => newMetric("mean")}
					onChange={(secondary) => set({ secondary })}
				/>
			</Stack>
			<Stack gap="s">
				<Text weight="medium">Shared metrics</Text>
				<Text variant="small" tone="muted" wrap="pretty">
					Measured the same way in every experiment linking them: a change to one reaches them all.
				</Text>
				<SharedLinks links={draft.links} onChange={(links) => set({ links })} />
			</Stack>
			{draft.flagMode === "new" && (
				<Row>
					<HoldoutPicker value={draft.holdout} onChange={(holdout) => set({ holdout })} />
				</Row>
			)}
			<Stack gap="s">
				<Text weight="medium">How it's sized</Text>
				<Row gap="s" flexWrap alignItems="start">
					<Input
						label="Who'd see it: views of the page"
						description="Empty: its flag's calls, else every page viewed"
						size="sm"
						placeholder="/pricing"
						value={draft.traffic}
						onChange={(event) => set({ traffic: event.target.value })}
					/>
					<Select
						label="Page path"
						size="sm"
						value={draft.trafficMatch}
						onValueChange={(next) => {
							if (next === "exact" || next === "icontains") set({ trafficMatch: next });
						}}
						items={[
							{ value: "exact", label: "Is" },
							{ value: "icontains", label: "Contains" },
						]}
					>
						<Select.Option value="exact">Is</Select.Option>
						<Select.Option value="icontains">Contains</Select.Option>
					</Select>
					<Input
						label="Smallest change worth seeing, %"
						size="sm"
						inputMode="decimal"
						value={draft.effect}
						onChange={(event) => set({ effect: event.target.value })}
						error={shown.effect}
					/>
					<Input
						label="At most, days"
						size="sm"
						inputMode="numeric"
						value={draft.maxDays}
						onChange={(event) => set({ maxDays: event.target.value })}
						error={shown.maxDays}
					/>
					<Select
						label="Visitors without consent"
						size="sm"
						value={draft.cookieless}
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
			</Stack>
			{Object.keys(shown).length > 0 && (
				<Text variant="small" tone="muted">
					Some fields need a look: each says what's wrong.
				</Text>
			)}
			{answered && <EstimateShown estimate={answered} />}
			{estimate.error && <Refused error={estimate.error} />}
			<Row gap="xs" flexWrap alignItems="center">
				<Button size="sm" variant="ghost" disabled={make.isPending} onClick={onClose}>
					Cancel
				</Button>
				<Button
					size="sm"
					variant={answered ? "secondary" : "primary"}
					loading={estimate.isPending}
					onClick={ask}
				>
					{answered ? "Estimate again" : "Estimate first"}
				</Button>
				{(answered || estimate.error) && (
					<Button
						size="sm"
						variant={answered?.recommendation === "guarded_rollout" ? "secondary" : "primary"}
						loading={make.isPending}
						onClick={submit}
					>
						{answered?.recommendation === "guarded_rollout"
							? "Make the experiment anyway"
							: "Make the experiment"}
					</Button>
				)}
				{answered?.recommendation === "guarded_rollout" && (
					<SearchLink to="/flags" search={{ new: true }}>
						Ship it behind a plain flag instead
					</SearchLink>
				)}
			</Row>
			<Text variant="small" tone="muted" wrap="pretty">
				It's made a draft: nobody sees it until you launch it from its page.
			</Text>
			<Outcome data={make.data} error={make.error} />
		</Stack>
	);
}

/** The variants and their shares, each a key and a percentage: 2 to 20 of them. */
export function Variants({
	variants,
	problems,
	onChange,
}: {
	variants: ExperimentDraft["variants"];
	problems: Problems;
	onChange: (variants: ExperimentDraft["variants"]) => void;
}) {
	return (
		<Stack gap="xs">
			<Text variant="small" weight="medium">
				Variants and their shares: keep them equal, and widen the rollout instead
			</Text>
			{variants.map((variant, i) => (
				// oxlint-disable-next-line react/no-array-index-key
				<Row key={i} gap="xs" flexWrap alignItems="start">
					<Input
						label="Key"
						size="sm"
						value={variant.key}
						onChange={(event) =>
							onChange(
								variants.map((one, j) => (j === i ? { ...one, key: event.target.value } : one)),
							)
						}
						error={problems[`variants.${i}.key`]}
					/>
					<Input
						label="Share, %"
						size="sm"
						inputMode="decimal"
						value={variant.share}
						onChange={(event) =>
							onChange(
								variants.map((one, j) => (j === i ? { ...one, share: event.target.value } : one)),
							)
						}
						error={problems[`variants.${i}.share`]}
					/>
					{variants.length > 2 && (
						<Button
							size="sm"
							variant="ghost"
							icon={<TrashIcon />}
							aria-label={`Take out ${variant.key || "the variant"}`}
							onClick={() => onChange(variants.filter((_, j) => j !== i))}
						/>
					)}
				</Row>
			))}
			{problems.variants && <Problem>{problems.variants}</Problem>}
			{variants.length < 20 && (
				<Row>
					<Button
						size="sm"
						variant="ghost"
						icon={<PlusIcon />}
						onClick={() => {
							// An even split of them all, adding up to 100.
							const shares = evenShares(variants.length + 1);
							onChange([
								...variants.map((one, i) => ({ ...one, share: shares[i] ?? "0" })),
								{ key: `test-${variants.length}`, share: shares.at(-1) ?? "0" },
							]);
						}}
					>
						Add a variant
					</Button>
				</Row>
			)}
		</Stack>
	);
}
