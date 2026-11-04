/**
 * One issue: how often over the range, to how many, its latest occurrence's
 * trace, and what it was seen on. Each card its own question: `error_issues`
 * for the issue and its latest event, a trend of its exceptions, and
 * `error_issue_breakdowns`.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Stack } from "@plovent/ui";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import {
	BreakdownList,
	Card,
	CardTabs,
	Facts,
	Kpi,
	KpiRow,
	Mono,
} from "../../components/cards.tsx";
import { LineChart } from "../../components/line-chart.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { StackTrace } from "../../components/stack-trace.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { formatAgo, formatCount, formatMoment, notesOn } from "../../lib/format.ts";
import { answer, notes } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { occurrenceOf } from "./exception.ts";
import { STATUSES } from "./status.ts";

const route = getRouteApi("/errors/$id");

const SEVERITY = {
	low: "secondary",
	medium: "warning",
	high: "error",
	critical: "error",
} as const;

export function Issue() {
	return (
		<Asked fallback={<PageHeader title="Issue" up={{ href: "/errors", label: "Errors" }} />}>
			<Issued />
		</Asked>
	);
}

/** The issue as the list has it, in the range: none where it had no occurrence. */
function useIssue() {
	const project = useProject();
	const { id } = route.useParams();
	const { from } = useRange();
	const { data } = useSuspenseQuery(
		answer(project.id, {
			kind: "error_issues",
			issue: id,
			window: { from },
			buckets: 0,
			last_event: true,
			limit: 1,
		}),
	);
	return data.results?.issues[0] ?? null;
}

function Issued() {
	const issue = useIssue();
	const { long, stale } = useRange();
	if (!issue) {
		return (
			<>
				<PageHeader title="Issue" up={{ href: "/errors", label: "Errors" }}>
					<RangeChoice />
				</PageHeader>
				<Card title="Nothing in this range" wide>
					<Nothing
						title={`No occurrences in the last ${long}`}
						description="Pick a longer range to see when it last happened."
					/>
				</Card>
			</>
		);
	}
	const occurrence = issue.last_event ? occurrenceOf(issue.last_event.properties) : null;
	const status = STATUSES.find((s) => s.value === issue.status)?.label ?? issue.status;
	return (
		<>
			<PageHeader
				title={issue.name}
				up={{ href: "/errors", label: "Errors" }}
				description={issue.description}
			>
				<RangeChoice />
			</PageHeader>
			<PageBody>
				<KpiRow stale={stale}>
					<Kpi label="Occurrences" value={formatCount(issue.aggregations?.occurrences ?? 0)} />
					<Kpi label="People" value={formatCount(issue.aggregations?.users ?? 0)} />
					<Kpi label="Sessions" value={formatCount(issue.aggregations?.sessions ?? 0)} />
				</KpiRow>
				<Card title="Occurrences" wide stale={stale}>
					<Asked fallback={<Placeholder height="chart" />}>
						<Occurrences issue={issue.id} />
					</Asked>
				</Card>
				<Card title="Latest occurrence" stale={stale}>
					{occurrence?.exceptions.length ? (
						<Stack gap="l">
							{occurrence.exceptions.map((exception, index) => (
								// Chained exceptions in the order thrown: their place is their key.
								// oxlint-disable-next-line react/no-array-index-key
								<StackTrace key={index} exception={exception} />
							))}
						</Stack>
					) : (
						<Nothing title="No trace" description="Its latest event carried no exception." />
					)}
				</Card>
				<Stack gap="m">
					<Card title="About" stale={stale}>
						<Facts
							facts={[
								{
									label: "Status",
									value: (
										<Badge variant={issue.status === "active" ? "warning" : "secondary"}>
											{status}
										</Badge>
									),
								},
								{
									label: "Severity",
									value: issue.severity ? (
										<Badge variant={SEVERITY[issue.severity]}>{issue.severity}</Badge>
									) : (
										"–"
									),
								},
								{ label: "First seen", value: <When at={issue.first_seen} /> },
								{ label: "Last seen", value: <When at={issue.last_seen} /> },
								...(occurrence?.release
									? [{ label: "Release", value: <Mono>{occurrence.release.slice(0, 12)}</Mono> }]
									: []),
								...(occurrence?.browser ? [{ label: "Browser", value: occurrence.browser }] : []),
							]}
						/>
					</Card>
					<SeenOn issue={issue.id} />
				</Stack>
			</PageBody>
		</>
	);
}

/** A moment as how long ago, in full on hover. */
function When({ at }: { at: string }) {
	return (
		<time dateTime={at} title={formatMoment(at)}>
			{formatAgo(at)}
		</time>
	);
}

function Occurrences({ issue }: { issue: string }) {
	const project = useProject();
	const { from, interval, long } = useRange();
	const { data } = useSuspenseQuery(
		answer(project.id, {
			kind: "trend",
			series: [{ event: "$exception", math: "total" }],
			filters: [{ type: "event", key: "$exception_issue_id", operator: "exact", value: issue }],
			// Each event once, as the issue's own count has it.
			dedupe: true,
			interval,
			window: { from },
		}),
	);
	const periods = data.results?.periods ?? [];
	// A deploy's annotation beside the errors it brought.
	const { data: marked = [] } = useQuery(notes(project.id, periods[0] ?? from));
	return (
		<LineChart
			label={`Occurrences each ${interval} over the last ${long}`}
			periods={periods}
			interval={interval}
			timeZone={data.meta.timezone}
			current={data.results?.series[0]?.values ?? []}
			format={formatCount}
			currentName="Occurrences"
			notes={notesOn(periods, marked)}
		/>
	);
}

const SEEN_ON = [
	{ value: "$pathname", label: "Pages" },
	{ value: "$browser", label: "Browsers" },
	{ value: "$os", label: "OS" },
	{ value: "$app_version", label: "Releases" },
] as const;
type SeenBy = (typeof SEEN_ON)[number]["value"];

function SeenOn({ issue }: { issue: string }) {
	const { stale } = useRange();
	const [by, setBy] = useState<SeenBy>("$pathname");
	return (
		<Card
			title="Seen on"
			stale={stale}
			aside={<CardTabs tabs={SEEN_ON} value={by} onChange={setBy} />}
		>
			<Asked fallback={<Placeholder height="list" />}>
				<Breakdown issue={issue} by={by} />
			</Asked>
		</Card>
	);
}

function Breakdown({ issue, by }: { issue: string; by: SeenBy }) {
	const project = useProject();
	const { from } = useRange();
	// Every tab in one question: switching tabs asks nothing new.
	const { data } = useSuspenseQuery(
		answer(project.id, {
			kind: "error_issue_breakdowns",
			issue,
			window: { from },
			breakdown_properties: SEEN_ON.map((tab) => tab.value),
			max_values_per_property: 6,
		}),
	);
	const property = data.results?.[by];
	if (!property?.values.length)
		return <Nothing title="Not recorded" description="Its occurrences don't carry this." />;
	return (
		<BreakdownList
			head={[SEEN_ON.find((tab) => tab.value === by)?.label ?? by, "Occurrences"]}
			rows={property.values.map((row) => {
				const value =
					row.value === "$$_posthog_breakdown_null_$$"
						? "(none)"
						: by === "$app_version"
							? row.value.slice(0, 12)
							: row.value;
				return {
					key: row.value,
					label: by === "$pathname" || by === "$app_version" ? <Mono>{value}</Mono> : value,
					fill: row.count / Math.max(1, property.total_count),
					value: formatCount(row.count),
				};
			})}
		/>
	);
}
