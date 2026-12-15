/**
 * The project's errors, grouped into issues as ingest groups exceptions
 * (API.md §5.22): each issue's volume over the range, how often and to how
 * many, and when last seen. One question, `error_issues`. An issue newer
 * than the tables' last update is listed from its live count, marked Live,
 * and an issue's occurrences since that update are said beside its own.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { BellIcon } from "@phosphor-icons/react";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";

import { Breaks, Shortened } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { SearchLink } from "../../components/form-parts.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { Sparkline } from "../../components/sparkline.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { formatAgo, formatCount, formatMoment } from "../../lib/format.ts";
import { answer } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { type IssueStatus, STATUSES } from "./status.ts";

const route = getRouteApi("/errors/");

/** Bins of each issue's volume, whatever the range. */
const BUCKETS = 24;

export function Issues() {
	const navigate = route.useNavigate();
	const status = route.useSearch().status ?? "active";
	const { stale } = useRange();
	return (
		<>
			<PageHeader title="Errors">
				<Segmented
					label="Status"
					value={status}
					options={[...STATUSES, { value: "all", label: "All" }]}
					onChange={(next) => {
						void navigate({
							search: (previous) => ({
								...previous,
								status:
									next === "active" ? undefined : (next as Exclude<IssueStatus, "active"> | "all"),
							}),
						});
					}}
				/>
				<RangeChoice />
				<SearchLink to="/alerts" search={{ errors: true }}>
					<BellIcon aria-hidden />
					Notifications
				</SearchLink>
			</PageHeader>
			<PageBody>
				<Card title="Issues" wide stale={stale}>
					<Asked fallback={<Placeholder height="list" />}>
						<IssueTable status={status} />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

function IssueTable({ status }: { status: IssueStatus | "all" }) {
	const project = useProject();
	const { from, long } = useRange();
	const { data } = useSuspenseQuery(
		answer(project.id, {
			kind: "error_issues",
			window: { from },
			status,
			order_by: "last_seen",
			buckets: BUCKETS,
			limit: 100,
		}),
	);
	const issues = data.results?.issues ?? [];
	if (!issues.length) {
		return (
			<Nothing
				title={
					status === "all"
						? `No errors in the last ${long}`
						: `No ${status} issues in the last ${long}`
				}
				description="Exceptions your site captures are grouped into issues here."
			/>
		);
	}
	return (
		<>
			<Table>
				<Table.Header>
					<Table.Row>
						<Table.Head>Issue</Table.Head>
						<Table.Head className="max-md:hidden">Volume</Table.Head>
						{/* On a phone the word alone took a third of the row from the issue's own. */}
						<Table.Head className="text-end">
							<Shortened short="Count">Occurrences</Shortened>
						</Table.Head>
						<Table.Head className="text-end max-sm:hidden">People</Table.Head>
						<Table.Head className="text-end">Last seen</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{issues.map((issue) => {
						const where = [issue.function, issue.source].filter(Boolean).join(" · ");
						const volume = issue.aggregations?.volume_buckets.map((bucket) => bucket.value) ?? [];
						return (
							<Table.Row key={issue.id}>
								<Table.Cell className="max-w-0 w-full">
									<Stack gap="2xs" minWidth="0">
										<Text weight="medium">
											<Link href={`/errors/${issue.id}`}>
												<Breaks>{issue.name}</Breaks>
											</Link>{" "}
											{issue.provisional && <Badge variant="secondary">Live</Badge>}{" "}
											{issue.status !== "active" && status === "all" && (
												<Badge variant="secondary">
													{STATUSES.find((s) => s.value === issue.status)?.label}
												</Badge>
											)}
										</Text>
										<Text variant="small" tone="muted" wrap="pretty">
											<Breaks>{issue.description}</Breaks>
										</Text>
										{where && (
											<Text variant="small" tone="muted">
												<code>
													<Breaks>{where}</Breaks>
												</code>
											</Text>
										)}
									</Stack>
								</Table.Cell>
								<Table.Cell className="max-md:hidden">
									<Sparkline counts={volume} label={`Occurrences over the last ${long}`} />
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									<Stack gap="2xs">
										<Text>
											{issue.provisional
												? formatCount(issue.since_committed ?? 0)
												: formatCount(issue.aggregations?.occurrences ?? 0)}
										</Text>
										{!issue.provisional && (issue.since_committed ?? 0) > 0 && (
											<Text variant="small" tone="muted">
												+{formatCount(issue.since_committed ?? 0)} live
											</Text>
										)}
									</Stack>
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums max-sm:hidden">
									{issue.provisional ? "–" : formatCount(issue.aggregations?.users ?? 0)}
								</Table.Cell>
								<Table.Cell className="whitespace-nowrap text-end">
									<time dateTime={issue.last_seen} title={formatMoment(issue.last_seen)}>
										{formatAgo(issue.last_seen)}
									</time>
								</Table.Cell>
							</Table.Row>
						);
					})}
				</Table.Body>
			</Table>
			{/* The list is the latest so many: said where there are more, never left to look whole. */}
			{data.results?.has_more && (
				<Text variant="small" tone="muted" wrap="pretty">
					The {formatCount(issues.length)} seen latest: there are more. A shorter range, or one
					status, lists fewer.
				</Text>
			)}
		</>
	);
}
