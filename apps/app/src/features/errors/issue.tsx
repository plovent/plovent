/**
 * One issue: how often over the range, to how many, its latest occurrence's
 * trace, and what it was seen on. Each card its own question: `error_issues`
 * for the issue and its latest event, a trend of its exceptions, and
 * `error_issue_breakdowns`. What arrived since the tables' last update is
 * said apart, live, as the list counts it.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Stack, Text } from "@plovent/ui";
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
import { ActorList } from "../../components/actors.tsx";
import { LineChart } from "../../components/line-chart.tsx";
import { Panel } from "../../components/panel.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { StackTrace } from "../../components/stack-trace.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import type { Question } from "../../lib/api.ts";
import {
	formatAgo,
	formatCount,
	formatMoment,
	formatPeriodTitle,
	notesOn,
} from "../../lib/format.ts";
import { answer, notes } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { DiagnosisCard } from "./diagnosis.tsx";
import { IssueActions } from "./issue-actions.tsx";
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
	const project = useProject();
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
					<Kpi
						label={issue.provisional ? "Occurrences, live" : "Occurrences"}
						value={formatCount(
							issue.provisional
								? (issue.since_committed ?? 0)
								: (issue.aggregations?.occurrences ?? 0),
						)}
					/>
					<Kpi
						label="People"
						value={issue.provisional ? "–" : formatCount(issue.aggregations?.users ?? 0)}
					/>
					<Kpi
						label="Sessions"
						value={issue.provisional ? "–" : formatCount(issue.aggregations?.sessions ?? 0)}
					/>
				</KpiRow>

				<DiagnosisCard project={project.id} issue={issue.id} />

				<OccurrencesCard
					issue={issue.id}
					since={issue.since_committed ?? 0}
					stale={stale}
					live={
						issue.provisional
							? "New since the tables' last update: counted as it arrived. Its people, sessions, chart and trace follow within minutes."
							: (issue.since_committed ?? 0) > 0
								? `${formatCount(issue.since_committed ?? 0)} more since the tables' last update, counted as they arrived: in these figures within minutes.`
								: null
					}
				/>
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
						<Nothing
							title="No trace"
							description={
								issue.provisional
									? "Its latest event reaches the tables within minutes, and its trace shows then."
									: "Its latest event carried no exception."
							}
						/>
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
						<IssueActions
							project={project.id}
							issue={issue.id}
							status={issue.status}
							severity={issue.severity}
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

/** A period of the occurrences opened: the trend, the period as it gives it, and its count. */
interface Opened {
	question: Question<"trend">;
	period: string;
	title: string;
	count: number;
}

/** The occurrences over the range, a period of which opens the people who hit it. */
function OccurrencesCard({
	issue,
	since,
	stale,
	live,
}: {
	issue: string;
	/** Its exceptions counted after the tables' last update. */
	since: number;
	stale: boolean;
	/** What arrived after the tables' last update, said apart: provisional. */
	live: string | null;
}) {
	const [opened, setOpened] = useState<Opened | null>(null);
	return (
		<>
			<Card title="Occurrences" wide stale={stale}>
				<Stack gap="s">
					{live && (
						<Text variant="small" tone="muted">
							{live}
						</Text>
					)}
					<Asked fallback={<Placeholder height="chart" />}>
						<Occurrences issue={issue} since={since} onOpen={setOpened} />
					</Asked>
				</Stack>
			</Card>
			<Panel
				open={opened !== null}
				onOpenChange={(open) => {
					if (!open) setOpened(null);
				}}
				title={opened ? `${formatCount(opened.count)} occurrences, ${opened.title}` : ""}
				description="The people who hit it, most occurrences first, each with the recordings of them."
			>
				{opened && (
					<Asked fallback={<Placeholder height="list" />}>
						<ActorList
							question={{ kind: "actors", question: opened.question, period: opened.period }}
							words={{
								seen: (actor) =>
									`${formatCount(actor.events)} ${actor.events === 1 ? "occurrence" : "occurrences"}, last`,
								watch: "Watch the latest",
								marked: "Hit it here",
							}}
						/>
					</Asked>
				)}
			</Panel>
		</>
	);
}

/**
 * The period the tables' last update falls in, and those after it: their
 * counts provisional. Undefined where the answer does not say when that was.
 */
function provisionalFromOf(periods: readonly string[], committed: string | undefined) {
	if (!committed) return undefined;
	const at = Date.parse(committed);
	if (!Number.isFinite(at)) return undefined;
	let from: number | undefined;
	for (const [i, period] of periods.entries()) if (Date.parse(period) <= at) from = i;
	return from ?? 0;
}

function Occurrences({
	issue,
	since,
	onOpen,
}: {
	issue: string;
	/** Its exceptions counted after the tables' last update: added to the last period, dotted. */
	since: number;
	onOpen: (opened: Opened) => void;
}) {
	const project = useProject();
	const { from, interval, long } = useRange();
	const question = {
		kind: "trend",
		series: [{ event: "$exception", math: "total" }],
		filters: [{ type: "event", key: "$exception_issue_id", operator: "exact", value: issue }],
		// Each event once, as the issue's own count has it.
		dedupe: true,
		interval,
		window: { from },
	} satisfies Question<"trend">;
	const { data } = useSuspenseQuery(answer(project.id, question));
	const periods = data.results?.periods ?? [];
	const committed = data.results?.series[0]?.values ?? [];
	const provisionalFrom = provisionalFromOf(periods, data.meta.committed_through);
	// What arrived since the tables' last update is in the latest period, counted live.
	const values =
		provisionalFrom !== undefined && since > 0 && committed.length > 0
			? committed.map((value, i) => (i === committed.length - 1 ? value + since : value))
			: committed;
	// A deploy's annotation beside the errors it brought.
	const { data: marked = [] } = useQuery(notes(project.id, periods[0] ?? from));
	return (
		<LineChart
			label={`Occurrences each ${interval} over the last ${long}`}
			periods={periods}
			interval={interval}
			timeZone={data.meta.timezone}
			current={values}
			format={formatCount}
			currentName="Occurrences"
			notes={notesOn(periods, marked)}
			pickHint="Click for the people who hit it"
			{...(provisionalFrom === undefined ? {} : { provisionalFrom })}
			onPick={(i) => {
				const period = periods[i];
				if (period === undefined) return;
				onOpen({
					question,
					period,
					title: formatPeriodTitle(period, interval, data.meta.timezone),
					count: values[i] ?? 0,
				});
			}}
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
