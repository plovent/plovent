/**
 * One experiment: what its results say to do, each metric's variants against
 * the control, and how it's set up. Its results are `GET
 * /v0/experiments/{id}/results` (API.md §5.39): asked of the events, with
 * Plovent's verdict on its primary metric. A person who may change
 * experiments runs it from here as an agent does (`lifecycle.tsx`): a
 * draft's estimate and launch, widening by the ladder, pausing, ending and
 * shipping; its guardrails, its change record with put-backs, and what
 * waits for approval. Once launched, each variant as its visitors saw it:
 * their recordings, and its heatmap beside the control's (`variant-views.tsx`).
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { PencilSimpleIcon } from "@phosphor-icons/react";
import { Stack, Text } from "@plovent/ui";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

import { Card, Facts, Mono } from "../../components/cards.tsx";
import { DetailPlaceholder } from "../../components/list-tools.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Failed, Nothing, Placeholder } from "../../components/states.tsx";
import {
	type Experiment as ExperimentObject,
	type ExperimentResults,
	mayChange,
	setExperimentGuardrails,
} from "../../lib/api.ts";
import { formatAgo, formatCount, formatMoment } from "../../lib/format.ts";
import {
	experiment as experimentQuery,
	experimentChanges,
	experimentGuards,
	results as resultsQuery,
	savedEstimate,
} from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { GuardrailsPanel } from "../changes/guardrails.tsx";
import { ChangeRecord } from "../changes/record.tsx";
import { PreviewLink } from "../flags/preview.tsx";
import { PendingRequests } from "../changes/requests.tsx";
import { statsDraftOf } from "./edit.ts";
import { EditExperiment, ExperimentActions } from "./edit-experiment.tsx";
import { EstimateShown } from "./estimate.tsx";
import { Lifecycle } from "./lifecycle.tsx";
import { StatusBadge } from "./status.tsx";
import { VariantViews } from "./variant-views.tsx";
import { headlineOf, whyOf } from "./verdict.ts";

const route = getRouteApi("/experiments/$id");

const UP = { href: "/experiments", label: "Experiments" };

const COOKIELESS = {
	control: "Held in the control",
	visits: "Each visit kept where the law allows",
} as const;

export function Experiment() {
	return (
		<Asked above={<PageHeader title="Experiment" up={UP} />} fallback={<DetailPlaceholder />}>
			<ExperimentShown />
		</Asked>
	);
}

/** Reads again everything a change to the experiment can move: its flag's too. */
function useReread(id: number) {
	const project = useProject();
	const queryClient = useQueryClient();
	return () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: ["experiments", project.id] }),
			queryClient.invalidateQueries({ queryKey: ["flags", project.id] }),
			queryClient.invalidateQueries({ queryKey: ["approvals", project.id] }),
			queryClient.invalidateQueries({ queryKey: experimentChanges(project.id, id).queryKey }),
		]);
}

function ExperimentShown() {
	const project = useProject();
	const id = Number(route.useParams().id);
	const { data: experiment } = useSuspenseQuery(experimentQuery(project.id, id));
	const reread = useReread(id);
	const [editing, setEditing] = useState(false);
	const changes = mayChange("experiment:write");
	return (
		<>
			<PageHeader title={experiment.name} up={UP} description={experiment.description ?? undefined}>
				{experiment.external && <Badge variant="outline">Another service's flag</Badge>}
				{experiment.archived && <Badge variant="outline">Archived</Badge>}
				<StatusBadge status={experiment.status} />
			</PageHeader>
			<PageBody>
				<PendingRequests scope="Experiment" item={String(experiment.id)} onDecided={reread} />
				{experiment.status === "draft" ? (
					<Card title="How long it needs" wide>
						<DraftEstimate experiment={experiment} />
					</Card>
				) : (
					<Asked fallback={<Placeholder height="chart" />}>
						<Results experiment={experiment} />
					</Asked>
				)}
				{experiment.status !== "draft" && experiment.start_date && (
					<VariantViews experiment={experiment} />
				)}
				{changes && (
					<Card title={experiment.status === "draft" ? "Launch it" : "Run it"} wide>
						<Lifecycle experiment={experiment} onChanged={reread} />
					</Card>
				)}
				{editing ? (
					<Card title="Change it" wide>
						<EditExperiment
							experiment={experiment}
							onDone={() => setEditing(false)}
							onChanged={reread}
						/>
					</Card>
				) : (
					<Card
						title="About"
						aside={
							changes && (
								<Button
									size="sm"
									variant="secondary"
									icon={<PencilSimpleIcon />}
									onClick={() => setEditing(true)}
								>
									Change it
								</Button>
							)
						}
					>
						<Stack gap="m">
							<Facts
								facts={[
									{
										label: "Flag",
										value: (
											<Link href={`/flags/${experiment.feature_flag_key}`}>
												<code>{experiment.feature_flag_key}</code>
											</Link>
										),
									},
									{
										label: "Split",
										value: experiment.variants
											.map((variant) => `${variant.key} ${variant.rollout_percentage}%`)
											.join(", "),
									},
									{
										label: "Started",
										value: experiment.start_date ? <When at={experiment.start_date} /> : "–",
									},
									...(experiment.end_date
										? [{ label: "Ended", value: <When at={experiment.end_date} /> }]
										: []),
									...(experiment.external
										? []
										: [
												{
													label: "Of the traffic",
													value: `${experiment.rollout_percentage ?? 100}%`,
												},
											]),
									{ label: "Goal", value: metricNames(experiment.metrics) },
									{ label: "Guardrail metrics", value: metricNames(experiment.metrics_secondary) },
									...sharedFacts(experiment),
									{ label: "Worked out", value: statsSaid(experiment) },
									{ label: "Runs at most", value: `${experiment.max_duration_days ?? 28} days` },
									...(experiment.conclusion
										? [
												{
													label: "Concluded",
													value: [experiment.conclusion, experiment.conclusion_comment]
														.filter(Boolean)
														.join(": "),
												},
											]
										: []),
									...cookielessFact(experiment),
								]}
							/>
							{changes && <ExperimentActions experiment={experiment} onChanged={reread} />}
						</Stack>
					</Card>
				)}
				{!experiment.external && experiment.variants.length > 0 && (
					<Card title="Preview" wide>
						<PreviewLink
							flagKey={experiment.feature_flag_key}
							variants={experiment.variants.map((variant) => variant.key)}
							onMade={reread}
						/>
					</Card>
				)}
				<Card title="Guardrails">
					<GuardrailsPanel
						query={experimentGuards(project.id, experiment.id)}
						scope="experiment:write"
						set={(change) => setExperimentGuardrails(project.id, experiment.id, change)}
						onChanged={reread}
					/>
				</Card>
				<Card title="Changes" wide>
					<ChangeRecord
						query={experimentChanges(project.id, experiment.id)}
						scope="experiment:write"
						onChanged={reread}
					/>
				</Card>
			</PageBody>
		</>
	);
}

/** Metrics by name, as the experiment keeps them. */
function metricNames(metrics: ExperimentObject["metrics"]): string {
	const names = (metrics ?? []).map((metric) =>
		typeof metric.name === "string"
			? metric.name
			: typeof metric.type === "string"
				? metric.type
				: "A metric",
	);
	return names.length ? names.join(", ") : "None";
}

/** The shared metrics it links and the holdout its rule names, where it has them. */
function sharedFacts(experiment: ExperimentObject): Array<{ label: string; value: ReactNode }> {
	const links = experiment.saved_metrics ?? [];
	const holdout = experiment.holdout as { name?: string; exclusion_percentage?: number } | null;
	return [
		...(links.length
			? [
					{
						label: "Shared metrics",
						value: links
							.map((link) =>
								typeof link.name === "string" ? link.name : `Shared metric ${String(link.id)}`,
							)
							.join(", "),
					},
				]
			: []),
		...(holdout
			? [{ label: "Holdout", value: `${holdout.name}, ${holdout.exclusion_percentage}% held out` }]
			: []),
	];
}

/** How its results are worked out, in a few words. */
function statsSaid(experiment: ExperimentObject): string {
	const stats = statsDraftOf(experiment);
	const said =
		stats.method === "bayesian"
			? [`Bayesian, ${stats.ciLevel}% intervals`]
			: [`Frequentist, alpha ${stats.alpha}`, ...(stats.sequential ? ["sequential"] : [])];
	if (stats.difference === "absolute") said.push("absolute lift");
	if (stats.cuped) said.push(`CUPED over ${stats.cupedDays} days`);
	if (stats.baseline) said.push(`against ${stats.baseline}`);
	return said.join(", ");
}

/** A draft's estimate: its first primary metric over who'd see it now. */
function DraftEstimate({ experiment }: { experiment: ExperimentObject }) {
	const project = useProject();
	const estimate = useQuery({
		...savedEstimate(project.id, experiment.id),
		enabled: (experiment.metrics?.length ?? 0) > 0,
		retry: false,
	});
	if (!experiment.metrics?.length)
		return <Nothing title="No goal yet" description="It needs a primary metric to be sized." />;
	if (estimate.isPending) return <Placeholder height="list" />;
	if (estimate.isError)
		return <Failed error={estimate.error} retry={() => void estimate.refetch()} />;
	if (!estimate.data.estimate)
		return <Nothing title="Not estimated" description="Nothing to size it by yet." />;
	return (
		<Stack gap="s">
			<Text variant="small" tone="muted">
				Nobody sees it until it launches: its results start then.
			</Text>
			<EstimateShown estimate={estimate.data.estimate} />
		</Stack>
	);
}

function cookielessFact(experiment: ExperimentObject): Array<{ label: string; value: ReactNode }> {
	const mode = (experiment as { cookieless?: keyof typeof COOKIELESS }).cookieless;
	return mode && COOKIELESS[mode]
		? [{ label: "Visitors without consent", value: COOKIELESS[mode] }]
		: [];
}

/** A moment as how long ago, in full on hover. */
function When({ at }: { at: string }) {
	return (
		<time dateTime={at} title={formatMoment(at)}>
			{formatAgo(at)}
		</time>
	);
}

function Results({ experiment }: { experiment: ExperimentObject }) {
	const project = useProject();
	const { data } = useSuspenseQuery(resultsQuery(project.id, experiment.id));
	const verdict = data.verdict;
	const kinds = kindsOf(experiment);
	// How each lift is taken: the experiment's own setting, which every metric's question asks by.
	const { difference } = statsDraftOf(experiment);
	return (
		<>
			{verdict && (
				<Card
					title="What it says"
					wide
					aside={verdict.final ? <Badge variant="secondary">Final</Badge> : undefined}
				>
					<VerdictShown verdict={verdict} />
				</Card>
			)}
			{(data.results as unknown as MetricResult[]).map((metric) => (
				<Card
					key={metric.uuid}
					wide
					title={
						<>
							{metric.name}{" "}
							<Text variant="small" tone="muted">
								{metric.role === "primary" ? "Primary" : "Secondary"}
							</Text>
						</>
					}
				>
					<Metric metric={metric} kind={kinds.get(metric.uuid)} difference={difference} />
				</Card>
			))}
		</>
	);
}

type Verdict = NonNullable<ExperimentResults["verdict"]>;

const OUTCOMES: Record<string, string> = {
	wins: "better",
	loses: "worse",
	flat: "ruled out the change it was sized for",
	open: "not settled",
	insufficient: "too few yet",
};

/**
 * The verdict, said for a person: what to do and why; each variant against
 * the control, with the effects the data still allow; and every guardrail
 * a variant made worse, a trade-off that's a person's to decide.
 */
function VerdictShown({ verdict }: { verdict: Verdict }) {
	const variants = verdict.variants as Array<{
		key: string;
		outcome: string;
		delta: number | null;
		interval: [number, number] | null;
		exposures: number;
	}>;
	const harmed = verdict.harmed as Array<{ name: string; variant: string; delta: number | null }>;
	const relative = verdict.difference === "relative";
	const said = (n: number) =>
		relative ? percent(n) : `${n > 0 ? "+" : ""}${Number(n.toPrecision(3))}`;
	return (
		<Stack gap="s">
			<Text weight="semibold">{headlineOf(verdict)}</Text>
			<Text variant="small" tone="muted" wrap="pretty">
				{whyOf(verdict)}
			</Text>
			{variants.length > 0 && (
				<Stack as="ul" gap="2xs">
					{variants.map((variant) => (
						<Stack as="li" key={variant.key} gap="2xs">
							<Text variant="small">
								<Mono>{variant.key}</Mono>: {OUTCOMES[variant.outcome] ?? variant.outcome}
								{variant.delta !== null && `, ${said(variant.delta)}`}
								{variant.interval &&
									` (the data allow ${said(variant.interval[0])} to ${said(variant.interval[1])})`}
								{` · ${formatCount(variant.exposures)} exposed`}
							</Text>
						</Stack>
					))}
				</Stack>
			)}
			{harmed.length > 0 && (
				<Stack gap="2xs">
					<Text variant="small" weight="medium">
						Made worse
					</Text>
					{harmed.map((harm) => (
						<Text key={`${harm.name}-${harm.variant}`} variant="small" wrap="pretty">
							{harm.name}, by <Mono>{harm.variant}</Mono>
							{harm.delta !== null && `: ${said(harm.delta)}`}
						</Text>
					))}
				</Stack>
			)}
		</Stack>
	);
}

/**
 * One metric's result, as the results list it: the API types them as JSON,
 * each its experiment question's answer (`ExperimentAnswer`) or its error.
 */
interface MetricResult {
	uuid: string;
	name: string;
	role: "primary" | "secondary";
	answer?: {
		results: {
			baseline: Sums;
			variant_results: Array<
				Sums & {
					method: "bayesian" | "frequentist";
					delta: number | null;
					chance_to_win?: number | null;
					p_value?: number | null;
				}
			>;
		} | null;
	};
	error?: { detail?: string };
}
interface Sums {
	key: string;
	number_of_samples: number;
	sum: number;
	/** A ratio's denominator's sum, and a retention's, those who started: what its figure is over. */
	denominator_sum?: number | null;
	validation_failures: string[];
}

/** What a metric's figure is: a rate of those exposed, a ratio of two sums, or a mean per one exposed. */
type MetricKind = "rate" | "ratio" | "mean";

const HEADS: Record<MetricKind, string> = { rate: "Rate", ratio: "Ratio", mean: "Average" };

/** Each metric's kind, by its uuid: the experiment's own, and those of the shared metrics it links. */
function kindsOf(experiment: ExperimentObject): Map<string, MetricKind> {
	const kinds = new Map<string, MetricKind>();
	const metrics: unknown[] = [
		...(experiment.metrics ?? []),
		...(experiment.metrics_secondary ?? []),
		...(experiment.saved_metrics ?? []).map((link) => link.metric),
	];
	for (const metric of metrics) {
		if (typeof metric !== "object" || metric === null) continue;
		const { uuid, type, threshold } = metric as Record<string, unknown>;
		if (typeof uuid !== "string") continue;
		// A funnel's and a retention's are shares of people; so is a mean's with a threshold.
		const ofPeople = type === "funnel" || type === "retention" || typeof threshold === "number";
		kinds.set(uuid, type === "ratio" ? "ratio" : ofPeople ? "rate" : "mean");
	}
	return kinds;
}

/**
 * A variant's figure, as its statistics read it: its sum over its
 * denominator's where the metric has one (a ratio's, never those exposed),
 * else over those exposed. Null where there's nothing to divide by.
 */
function valueOf(row: Sums): number | null {
	const over = row.denominator_sum ?? row.number_of_samples;
	return over ? row.sum / over : null;
}

const decimal = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });

/** A figure to two places, or to three figures where it's under 1, so a small one never reads 0.00. */
const figure = (n: number) =>
	n === 0 || Math.abs(n) >= 1 ? decimal.format(n) : String(Number(n.toPrecision(3)));

/** A share, 0 to 1, as a percent to three figures: 3.12% and 3.49% stay apart. */
const share = (n: number) => `${Number((n * 100).toPrecision(3))}%`;

/**
 * A lift as the experiment takes it: relative, a percent of the baseline;
 * absolute, in the metric's own units, a rate's in percentage points.
 */
function changeSaid(delta: number, difference: "relative" | "absolute", kind: MetricKind) {
	if (difference === "relative") return percent(delta);
	const sign = delta > 0 ? "+" : "";
	return kind === "rate"
		? `${sign}${Number((delta * 100).toPrecision(3))} pts`
		: `${sign}${figure(delta)}`;
}

/** A p-value to two figures; one under a thousandth said as that. */
const pValueSaid = (p: number) => (p < 0.001 ? "<0.001" : String(Number(p.toPrecision(2))));
const FAILURES: Record<string, string> = {
	"not-enough-exposures": "Not enough people have seen it yet.",
	"not-enough-metric-data": "Not enough of them have done what it measures yet.",
	"baseline-mean-is-zero": "Nobody in the control has done what it measures yet.",
};

const percent = (n: number) => `${n > 0 ? "+" : ""}${Math.round(n * 1000) / 10}%`;

function Metric({
	metric,
	kind,
	difference,
}: {
	metric: MetricResult;
	/** What its figure is, where the experiment says: else a ratio where its sums have a denominator. */
	kind: MetricKind | undefined;
	difference: "relative" | "absolute";
}) {
	if (metric.error)
		return <Nothing title="Couldn't count it" description={metric.error.detail ?? ""} />;
	const counted = metric.answer?.results;
	if (!counted) return <Nothing title="No results" description="Nothing to count yet." />;
	const rows = [counted.baseline, ...counted.variant_results];
	const failures = [...new Set(rows.flatMap((row) => row.validation_failures))];
	const shown = kind ?? (counted.baseline.denominator_sum == null ? "mean" : "ratio");
	// A frequentist test gives a p-value, not a chance to win.
	const frequentist = counted.variant_results.some((one) => one.method === "frequentist");
	return (
		<Stack gap="s">
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head>Variant</Table.Head>
						<Table.Head className="text-end">Exposed</Table.Head>
						<Table.Head className="text-end">{HEADS[shown]}</Table.Head>
						<Table.Head className="text-end">Change</Table.Head>
						<Table.Head className="whitespace-nowrap text-end">
							{frequentist ? "p-value" : "Chance to win"}
						</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{rows.map((row, index) => {
						const result = index === 0 ? null : counted.variant_results[index - 1];
						const value = valueOf(row);
						return (
							<Table.Row key={row.key}>
								<Table.Cell>
									<Mono>{row.key}</Mono>
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{formatCount(row.number_of_samples)}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{value === null ? "–" : shown === "rate" ? share(value) : figure(value)}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{result?.delta == null ? "–" : changeSaid(result.delta, difference, shown)}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{frequentist
										? result?.p_value == null
											? "–"
											: pValueSaid(result.p_value)
										: result?.chance_to_win == null
											? "–"
											: `${Math.round(result.chance_to_win * 100)}%`}
								</Table.Cell>
							</Table.Row>
						);
					})}
				</Table.Body>
			</Table>
			{failures.map((failure) => (
				<Text key={failure} variant="small" tone="muted">
					{FAILURES[failure] ?? failure}
				</Text>
			))}
		</Stack>
	);
}
