/**
 * One experiment: what its results say to do, each metric's variants against
 * the control, and how it's set up. Its results are `GET
 * /v0/experiments/{id}/results` (API.md §5.39): asked of the events, with
 * Plovent's verdict on its primary metric.
 */

import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { Card, Facts, Mono } from "../../components/cards.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import type { Experiment as ExperimentObject } from "../../lib/api.ts";
import { formatAgo, formatCount, formatMoment } from "../../lib/format.ts";
import { experiment as experimentQuery, results as resultsQuery } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { StatusBadge } from "./status.tsx";
import { headlineOf, whyOf } from "./verdict.ts";

const route = getRouteApi("/experiments/$id");

const UP = { href: "/experiments", label: "Experiments" };

const COOKIELESS = {
	control: "Held in the control",
	visit_days: "Counted by visit day",
} as const;

export function Experiment() {
	return (
		<Asked fallback={<PageHeader title="Experiment" up={UP} />}>
			<ExperimentShown />
		</Asked>
	);
}

function ExperimentShown() {
	const project = useProject();
	const id = Number(route.useParams().id);
	const { data: experiment } = useSuspenseQuery(experimentQuery(project.id, id));
	return (
		<>
			<PageHeader title={experiment.name} up={UP} description={experiment.description ?? undefined}>
				<StatusBadge status={experiment.status} />
			</PageHeader>
			<PageBody>
				{experiment.status === "draft" ? (
					<Card title="Results" wide>
						<Nothing title="Not started" description="Its results start when it launches." />
					</Card>
				) : (
					<Asked fallback={<Placeholder height="chart" />}>
						<Results experiment={experiment} />
					</Asked>
				)}
				<Card title="About">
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
							...cookielessFact(experiment),
						]}
					/>
				</Card>
			</PageBody>
		</>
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
	return (
		<>
			{verdict && (
				<Card title="What it says" wide>
					<Stack gap="xs">
						<Text weight="semibold">{headlineOf(verdict)}</Text>
						<Text variant="small" tone="muted" wrap="pretty">
							{whyOf(verdict)}
						</Text>
					</Stack>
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
					<Metric metric={metric} />
				</Card>
			))}
		</>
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
	validation_failures: string[];
}
const FAILURES: Record<string, string> = {
	"not-enough-exposures": "Not enough people have seen it yet.",
	"not-enough-metric-data": "Not enough of them have done what it measures yet.",
	"baseline-mean-is-zero": "Nobody in the control has done what it measures yet.",
};

const percent = (n: number) => `${n > 0 ? "+" : ""}${Math.round(n * 1000) / 10}%`;

function Metric({ metric }: { metric: MetricResult }) {
	if (metric.error)
		return <Nothing title="Couldn't count it" description={metric.error.detail ?? ""} />;
	const counted = metric.answer?.results;
	if (!counted) return <Nothing title="No results" description="Nothing to count yet." />;
	const rows = [counted.baseline, ...counted.variant_results];
	const failures = [...new Set(rows.flatMap((row) => row.validation_failures))];
	return (
		<Stack gap="s">
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head>Variant</Table.Head>
						<Table.Head className="text-end">Exposed</Table.Head>
						<Table.Head className="text-end">Average</Table.Head>
						<Table.Head className="text-end">Change</Table.Head>
						<Table.Head className="whitespace-nowrap text-end">Chance to win</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{rows.map((row, index) => {
						const result = index === 0 ? null : counted.variant_results[index - 1];
						return (
							<Table.Row key={row.key}>
								<Table.Cell>
									<Mono>{row.key}</Mono>
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{formatCount(row.number_of_samples)}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{row.number_of_samples ? (row.sum / row.number_of_samples).toFixed(2) : "–"}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{result?.delta == null ? "–" : percent(result.delta)}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{result?.chance_to_win == null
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
