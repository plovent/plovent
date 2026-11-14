/**
 * An experiment run from its page, as the `running-measured-changes` skill
 * runs one (API.md §5.39, §5.45): a draft launched once its launch is seen
 * as a dry run, with its estimate and whom its flag would reach; a running
 * one widened a rung at a time, paused and resumed; ended with a
 * conclusion, or a variant shipped to everyone, as its verdict says. Each
 * takes the version the page read, so a change since is a conflict, not a
 * lost edit; and each is held to the project's agent policy where the person
 * has no full access, a refusal or a change request said as the API says it.
 * Another service's experiment only launches and ends here: its flag is
 * widened, paused and shipped where it lives.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { InputArea } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import {
	ApiError,
	endExperiment,
	type Experiment,
	isApprovalAsked,
	launchExperiment,
	pauseExperiment,
	resumeExperiment,
	rolloutExperiment,
	shipVariant,
	type Estimate,
} from "../../lib/api.ts";
import { results as resultsQuery, writes } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { DryRun, Outcome, ReachLine } from "../changes/outcome.tsx";
import { RolloutControl } from "../changes/rollout.tsx";
import { EstimateShown } from "./estimate.tsx";

type Conclusion = "won" | "lost" | "inconclusive" | "stopped_early" | "invalid";

const CONCLUSIONS: ReadonlyArray<{ value: Conclusion; label: string }> = [
	{ value: "won", label: "A variant won" },
	{ value: "lost", label: "The control won" },
	{ value: "inconclusive", label: "Inconclusive" },
	{ value: "stopped_early", label: "Stopped early" },
	{ value: "invalid", label: "Invalid: something went wrong" },
];

/** What the verdict suggests ending with. */
const CONCLUDED: Record<string, Conclusion> = {
	ship: "won",
	keep_control: "lost",
	inconclusive: "inconclusive",
	keep_running: "stopped_early",
};

const CONFLICT =
	"Someone changed this experiment since you opened it. It's shown as it is now: try again.";

/** The experiment's actions, by its status. */
export function Lifecycle({
	experiment,
	onChanged,
}: {
	experiment: Experiment;
	onChanged: () => Promise<unknown>;
}) {
	const running = experiment.status === "running";
	const paused = experiment.status === "paused";
	if (experiment.status === "draft")
		return <Launch experiment={experiment} onChanged={onChanged} />;
	return (
		<Stack gap="l">
			{(running || paused) && <PauseResume experiment={experiment} onChanged={onChanged} />}
			{running && !experiment.external && (
				<Stack gap="xs">
					<Text weight="medium">Widen it, or narrow it</Text>
					<Text variant="small" tone="muted" wrap="pretty">
						The share of people its rule enrolls; the split between variants stays as it is.
					</Text>
					<ExperimentRollout experiment={experiment} onChanged={onChanged} />
				</Stack>
			)}
			{(running || paused || experiment.status === "stopped") && (
				<Conclude experiment={experiment} onChanged={onChanged} />
			)}
		</Stack>
	);
}

/**
 * Why an estimate could not be made, where a launch's answer carries its
 * error in its place (`{ error: { code, detail } }`, the API's own body): its
 * detail, in the API's words. Null where it carries an estimate, or none.
 */
function estimateProblem(estimate: unknown): string | null {
	if (typeof estimate !== "object" || estimate === null || !("error" in estimate)) return null;
	const { error } = estimate as { error?: unknown };
	if (typeof error === "string") return error || null;
	if (typeof error !== "object" || error === null) return null;
	const { detail, code } = error as { detail?: unknown; code?: unknown };
	if (typeof detail === "string" && detail) return detail;
	return typeof code === "string" && code ? code : "it could not be made";
}

/** A draft launched: what it would do first, then launched. */
function Launch({
	experiment,
	onChanged,
}: {
	experiment: Experiment;
	onChanged: () => Promise<unknown>;
}) {
	const project = useProject();
	// A slot variant whose page was not rendered launches only where the person says they know.
	const [unseen, setUnseen] = useState(false);
	const asked = {
		expected_version: experiment.version,
		...(unseen ? { acknowledge_unrendered: true } : {}),
	};
	const preview = useMutation({
		mutationFn: () => launchExperiment(project.id, experiment.id, { ...asked, dry_run: true }),
	});
	const launch = useMutation({
		mutationFn: () => launchExperiment(project.id, experiment.id, asked),
		onSettled: onChanged,
	});
	const unrendered = [preview.error, launch.error].some(
		(error) =>
			error instanceof ApiError &&
			error.body?.code === "slot_checks_failed" &&
			error.message.includes("acknowledge_unrendered"),
	);
	const would =
		preview.data && !isApprovalAsked(preview.data)
			? (preview.data as Experiment & { reach?: unknown; blockers?: unknown })
			: null;
	const estimate = would?.estimate as Estimate | { error?: unknown } | null | undefined;
	const noEstimate = estimateProblem(estimate);
	return (
		<Stack gap="m">
			<Text variant="small" wrap="pretty">
				Launching turns its flag on and starts counting: its results start from then.
				{experiment.external
					? " Its flag is another service's: roll it out there."
					: ` ${experiment.rollout_percentage ?? 100}% of those its rule targets enter it.`}
			</Text>
			{would && (
				<Stack gap="s" aria-live="polite">
					<ReachLine reach={would.reach} />
					{noEstimate !== null ? (
						<Stack gap="2xs">
							<Text variant="small" tone="muted" wrap="pretty">
								No estimate: {noEstimate}
							</Text>
							<Text variant="small" tone="muted" wrap="pretty">
								It can launch without one: an estimate sizes it, and decides nothing.
							</Text>
						</Stack>
					) : estimate && "recommendation" in estimate ? (
						<EstimateShown estimate={estimate} />
					) : null}
				</Stack>
			)}
			<DryRun error={preview.error} blockers={would?.blockers} />
			{(unrendered || unseen) && (
				<Checkbox
					label="Launch its variants unseen: their pages were not rendered against the control"
					checked={unseen}
					onCheckedChange={(checked) => setUnseen(checked)}
				/>
			)}
			<Row gap="xs">
				<Button
					size="sm"
					variant={would ? "secondary" : "primary"}
					loading={preview.isPending}
					onClick={() => preview.mutate()}
				>
					See what launching would do
				</Button>
				{(would || preview.error) && (
					<Button
						size="sm"
						variant="primary"
						loading={launch.isPending}
						onClick={() => launch.mutate()}
					>
						Launch it
					</Button>
				)}
			</Row>
			<Outcome data={launch.data} error={launch.error} conflict={CONFLICT} />
		</Stack>
	);
}

/** Paused, those its rule targets get the flag's default; resumed, they're split again. */
function PauseResume({
	experiment,
	onChanged,
}: {
	experiment: Experiment;
	onChanged: () => Promise<unknown>;
}) {
	const project = useProject();
	const running = experiment.status === "running";
	const act = useMutation({
		mutationFn: () =>
			(running ? pauseExperiment : resumeExperiment)(project.id, experiment.id, experiment.version),
		onSettled: onChanged,
	});
	if (experiment.external) return null;
	return (
		<Stack gap="xs">
			<Row gap="xs" alignItems="center" flexWrap>
				<Button
					size="sm"
					variant={running ? "secondary-destructive" : "primary"}
					loading={act.isPending}
					onClick={() => act.mutate()}
				>
					{running ? "Pause it" : "Resume it"}
				</Button>
				<Text variant="small" tone="muted" wrap="pretty">
					{running
						? "Those it targets get the flag's default until it resumes."
						: "Paused: those it targets get the flag's default."}
				</Text>
			</Row>
			<Outcome data={act.data} error={act.error} conflict={CONFLICT} />
		</Stack>
	);
}

/** Its rule's share, by the ladder, as its flag's is. */
function ExperimentRollout({
	experiment,
	onChanged,
}: {
	experiment: Experiment;
	onChanged: () => Promise<unknown>;
}) {
	const project = useProject();
	const { data: held } = useQuery({ ...writes(project.id), retry: false });
	const flagVersion = (experiment.feature_flag as { version?: number } | null)?.version;
	return (
		<RolloutControl
			current={experiment.rollout_percentage ?? 100}
			ladder={held?.rollout?.ladder}
			ceiling={held?.rollout?.ceiling}
			onChanged={onChanged}
			send={(share, reason, dryRun) =>
				rolloutExperiment(project.id, experiment.id, {
					rollout_percentage: share,
					expected_version: experiment.version,
					...(flagVersion === undefined ? {} : { expected_flag_version: flagVersion }),
					...(reason ? { reason } : {}),
					...(dryRun ? { dry_run: true } : {}),
				})
			}
		/>
	);
}

/**
 * Ended with a conclusion, its flag as it is so people keep their variant;
 * or a variant shipped, its rule's whole split, to everyone if asked. The
 * verdict's decision is what's offered first.
 */
function Conclude({
	experiment,
	onChanged,
}: {
	experiment: Experiment;
	onChanged: () => Promise<unknown>;
}) {
	const project = useProject();
	const { data: results } = useQuery({ ...resultsQuery(project.id, experiment.id), retry: false });
	const verdict = results?.verdict ?? null;
	const tests = experiment.variants.map((variant) => variant.key);
	const [mode, setMode] = useState<"end" | "ship" | null>(null);
	const [conclusion, setConclusion] = useState<Conclusion>("inconclusive");
	const [comment, setComment] = useState("");
	const [variant, setVariant] = useState("");
	// Opened, the form starts from what the verdict says now.
	const open = (next: "end" | "ship") => {
		setMode(next);
		setConclusion(next === "ship" ? "won" : (CONCLUDED[verdict?.decision ?? ""] ?? "inconclusive"));
		setVariant(
			verdict?.decision === "ship" && verdict.variant
				? verdict.variant
				: (tests.find((key) => key !== "control") ?? tests[0] ?? ""),
		);
	};
	const [everyone, setEveryone] = useState(false);
	const said = {
		conclusion,
		...(comment.trim() ? { conclusion_comment: comment.trim() } : {}),
		expected_version: experiment.version,
	};
	const end = useMutation({
		mutationFn: () => endExperiment(project.id, experiment.id, said),
		onSettled: onChanged,
	});
	const shipPreview = useMutation({
		mutationFn: () =>
			shipVariant(project.id, experiment.id, {
				variant_key: variant,
				release_to_everyone: everyone,
				...said,
				dry_run: true,
			}),
	});
	const ship = useMutation({
		mutationFn: () =>
			shipVariant(project.id, experiment.id, {
				variant_key: variant,
				release_to_everyone: everyone,
				...said,
			}),
		onSettled: onChanged,
	});
	const ended = experiment.status === "stopped";
	const canShip = !experiment.external;
	if (mode === null) {
		return (
			<Row gap="xs" flexWrap>
				{!ended && (
					<Button size="sm" variant="secondary" onClick={() => open("end")}>
						End it
					</Button>
				)}
				{canShip && (
					<Button
						size="sm"
						variant={verdict?.decision === "ship" ? "primary" : "secondary"}
						onClick={() => open("ship")}
					>
						{verdict?.decision === "ship" && verdict.variant
							? `Ship ${verdict.variant}`
							: "Ship a variant"}
					</Button>
				)}
			</Row>
		);
	}
	const shipWould =
		shipPreview.data && !isApprovalAsked(shipPreview.data)
			? (shipPreview.data as Experiment & { reach?: unknown; blockers?: unknown })
			: null;
	return (
		<Stack gap="s">
			<Text weight="medium">{mode === "end" ? "End it" : "Ship a variant"}</Text>
			<Text variant="small" tone="muted" wrap="pretty">
				{mode === "end"
					? "It stops counting now. Its flag stays as it is, so people keep their variant: turn the flag off or ship a variant after."
					: experiment.status === "running"
						? "Its rule gives everyone it enrolls this variant, and the experiment ends."
						: "Its rule gives everyone it enrolls this variant."}
			</Text>
			{verdict?.reason === "trade_off" && (
				<Text variant="small" wrap="pretty">
					The winner made a guardrail metric worse: whether that's worth it is yours to decide.
				</Text>
			)}
			{mode === "ship" && (
				<Row gap="s" flexWrap alignItems="end">
					<Select
						label="Variant"
						size="sm"
						value={variant}
						onValueChange={(next) => {
							if (typeof next === "string") {
								setVariant(next);
								shipPreview.reset();
							}
						}}
						items={tests.map((key) => ({ value: key, label: key }))}
					>
						{tests.map((key) => (
							<Select.Option key={key} value={key}>
								{key}
							</Select.Option>
						))}
					</Select>
					<Checkbox
						label="To everyone, before the flag's other rules"
						checked={everyone}
						onCheckedChange={(checked) => {
							setEveryone(checked);
							shipPreview.reset();
						}}
					/>
				</Row>
			)}
			<Row gap="s" flexWrap alignItems="start">
				<Select
					label="Conclusion"
					size="sm"
					value={conclusion}
					onValueChange={(next) => {
						const found = CONCLUSIONS.find((one) => one.value === next);
						if (found) setConclusion(found.value);
					}}
					items={CONCLUSIONS.map((one) => ({ value: one.value, label: one.label }))}
				>
					{CONCLUSIONS.map((one) => (
						<Select.Option key={one.value} value={one.value}>
							{one.label}
						</Select.Option>
					))}
				</Select>
			</Row>
			<InputArea
				label="Why"
				size="sm"
				rows={2}
				maxLength={4000}
				placeholder="Purchases rose 4% with no guardrail worse."
				value={comment}
				onValueChange={setComment}
			/>
			{mode === "ship" && shipWould && <ReachLine reach={shipWould.reach} />}
			{mode === "ship" && <DryRun error={shipPreview.error} blockers={shipWould?.blockers} />}
			<Row gap="xs" flexWrap>
				<Button
					size="sm"
					variant="ghost"
					disabled={end.isPending || ship.isPending}
					onClick={() => setMode(null)}
				>
					Cancel
				</Button>
				{mode === "end" ? (
					<Button size="sm" variant="primary" loading={end.isPending} onClick={() => end.mutate()}>
						End it
					</Button>
				) : (
					<>
						<Button
							size="sm"
							variant="secondary"
							disabled={!variant}
							loading={shipPreview.isPending}
							onClick={() => shipPreview.mutate()}
						>
							See whom it would reach
						</Button>
						<Button
							size="sm"
							variant="primary"
							disabled={!variant}
							loading={ship.isPending}
							onClick={() => ship.mutate()}
						>
							Ship {variant}
						</Button>
					</>
				)}
			</Row>
			<Outcome
				data={mode === "end" ? end.data : ship.data}
				error={mode === "end" ? end.error : ship.error}
				conflict={CONFLICT}
			/>
		</Stack>
	);
}
