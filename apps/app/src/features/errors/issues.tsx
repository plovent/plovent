/**
 * The project's errors, grouped into issues as ingest groups exceptions
 * (API.md §5.22): each issue's volume over the range, how often and to how
 * many, when first and last seen, and how bad someone said it is. Kept to a
 * status, a severity or what an occurrence says, ordered, and resolved in
 * place. One question, `error_issues`, a page at a time. An issue newer
 * than the tables' last update is listed from its live count, marked Live,
 * and an issue's occurrences since that update are said beside its own.
 * What's searched stays on the page, as it finds a person's email too.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { BellIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQueries } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";

import { Breaks, Shortened } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { SearchLink } from "../../components/form-parts.tsx";
import { Find, useSettled } from "../../components/list-tools.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { Sparkline } from "../../components/sparkline.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import type { AnswerTo, Question } from "../../lib/api.ts";
import { formatAgo, formatCount, formatMoment } from "../../lib/format.ts";
import { answer } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { QuickStatus } from "./issue-actions.tsx";
import { type IssueOrder, type IssueStatus, ORDERS, SEVERITIES, STATUSES } from "./status.ts";

const route = getRouteApi("/errors/");

const DOCS = "https://plovent.com/docs/errors";

/** Bins of each issue's volume, whatever the range. */
const BUCKETS = 24;

/** A page of issues. */
const PAGE = 50;

const ORDER_CHOICES = Object.fromEntries(ORDERS.map((one) => [one.value, one.label]));
const SEVERITY_CHOICES = {
	any: "Any severity",
	...Object.fromEntries(SEVERITIES.map((one) => [one.value, one.label])),
	none: "No severity",
};

type SeverityChoice = (typeof SEVERITIES)[number]["value"] | "none";

export function Issues() {
	const navigate = route.useNavigate();
	const search = route.useSearch();
	const status = search.status ?? "active";
	const order = search.order ?? "last_seen";
	const { stale } = useRange();
	const [typed, setTyped] = useState("");
	const wanted = typed.trim();
	// Asked once typing pauses; the list asked before stays in sight while the next is read.
	const searched = useDeferredValue(useSettled(wanted));
	return (
		<>
			<PageHeader
				title="Errors"
				description="Exceptions your sites and apps capture, each kind of them one issue."
			>
				<RangeChoice />
				<SearchLink to="/alerts" search={{ errors: true }}>
					<BellIcon aria-hidden />
					Notifications
				</SearchLink>
			</PageHeader>
			<PageBody>
				<Card
					title="Issues"
					wide
					stale={stale || searched !== wanted}
					aside={
						<Row gap="s" alignItems="center" flexWrap>
							<Find
								label="Search issues: a type, a message, a file, a function or a person's email"
								placeholder="Message, file, email"
								value={typed}
								onChange={setTyped}
							/>
							<Segmented
								label="Status"
								value={status}
								options={[...STATUSES, { value: "all", label: "All" }]}
								onChange={(next) => {
									void navigate({
										search: (previous) => ({
											...previous,
											status:
												next === "active"
													? undefined
													: (next as Exclude<IssueStatus, "active"> | "all"),
										}),
									});
								}}
							/>
							<Choice
								quiet
								label="Severity"
								value={search.severity ?? "any"}
								choices={SEVERITY_CHOICES}
								onChange={(next) => {
									void navigate({
										search: (previous) => ({
											...previous,
											severity: next === "any" ? undefined : (next as SeverityChoice),
										}),
									});
								}}
							/>
							<Choice
								quiet
								label="Order"
								value={order}
								choices={ORDER_CHOICES}
								onChange={(next) => {
									void navigate({
										search: (previous) => ({
											...previous,
											order:
												next === "last_seen"
													? undefined
													: (next as Exclude<IssueOrder, "last_seen">),
										}),
									});
								}}
							/>
						</Row>
					}
				>
					<Asked fallback={<Placeholder height="list" />}>
						<IssueTable
							// A list asked anew starts at its first page.
							key={`${status} ${order} ${search.severity} ${searched}`}
							status={status}
							order={order}
							severity={search.severity}
							search={searched}
						/>
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

type IssueRow = NonNullable<AnswerTo<Question<"error_issues">>["results"]>["issues"][number];

function IssueTable({
	status,
	order,
	severity,
	search,
}: {
	status: IssueStatus | "all";
	order: IssueOrder;
	severity: SeverityChoice | undefined;
	search: string;
}) {
	const project = useProject();
	const { from, long } = useRange();
	const [pages, setPages] = useState(1);
	// Shown until the page after it arrives, rather than the whole list giving way to a placeholder.
	const asked = useDeferredValue(pages);
	const answers = useSuspenseQueries({
		queries: Array.from({ length: asked }, (_, page) =>
			answer<Question<"error_issues">>(project.id, {
				kind: "error_issues",
				window: { from },
				status,
				order_by: order,
				order: "desc",
				...(severity === undefined
					? {}
					: {
							issue_filters: [
								severity === "none"
									? { type: "error_tracking_issue", key: "severity", operator: "is_not_set" }
									: {
											type: "error_tracking_issue",
											key: "severity",
											operator: "exact",
											value: severity,
										},
							],
						}),
				...(search ? { search } : {}),
				buckets: BUCKETS,
				limit: PAGE,
				...(page > 0 ? { offset: page * PAGE } : {}),
			}),
		),
	});
	// One seen since a page was read may move to the next: listed once.
	const issues = [
		...new Map(
			answers.flatMap(({ data }) => data.results?.issues ?? []).map((issue) => [issue.id, issue]),
		).values(),
	];
	const more = answers.at(-1)?.data.results?.has_more ?? false;
	if (!issues.length) {
		if (search || severity !== undefined) {
			return (
				<Nothing
					title="No issue matches"
					description={`Nothing ${status === "all" ? "" : `${status} `}in the last ${long} fits what you asked for. Every status, any severity or a longer range may.`}
				/>
			);
		}
		return (
			<Nothing
				title={
					status === "all"
						? `No errors in the last ${long}`
						: `No ${status} issues in the last ${long}`
				}
				description="Exceptions your site captures are grouped into issues here."
				action={
					<Link href={DOCS} target="_blank" rel="noreferrer">
						What is captured
					</Link>
				}
			/>
		);
	}
	return (
		<Stack gap="m">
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
						<Table.Head className="whitespace-nowrap text-end max-lg:hidden">First seen</Table.Head>
						<Table.Head className="whitespace-nowrap text-end">Last seen</Table.Head>
						<Table.Head className="max-lg:hidden">
							<Text visuallyHidden>Actions</Text>
						</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{issues.map((issue) => (
						<IssueTableRow key={issue.id} issue={issue} long={long} all={status === "all"} />
					))}
				</Table.Body>
			</Table>
			{more && (
				<Row gap="s" alignItems="center">
					<Button
						size="sm"
						variant="secondary"
						loading={asked !== pages}
						onClick={() => setPages(pages + 1)}
					>
						Show more
					</Button>
					<Text variant="small" tone="muted">
						The first {formatCount(issues.length)} shown.
					</Text>
				</Row>
			)}
		</Stack>
	);
}

function IssueTableRow({
	issue,
	long,
	all,
}: {
	issue: IssueRow;
	long: string;
	/** Whether the list holds every status: each issue's own is then said. */
	all: boolean;
}) {
	const project = useProject();
	const where = [issue.function, issue.source].filter(Boolean).join(" · ");
	const volume = issue.aggregations?.volume_buckets.map((bucket) => bucket.value) ?? [];
	const severity = SEVERITIES.find((one) => one.value === issue.severity);
	return (
		<Table.Row>
			<Table.Cell className="max-w-0 w-full">
				<Stack gap="2xs" minWidth="0">
					<Text weight="medium">
						<Link href={`/errors/${issue.id}`}>
							<Breaks>{issue.name}</Breaks>
						</Link>{" "}
						{issue.provisional && <Badge variant="secondary">Live</Badge>}{" "}
						{severity && <Badge variant={severity.badge}>{severity.label}</Badge>}{" "}
						{issue.status !== "active" && all && (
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
			<Table.Cell className="whitespace-nowrap text-end max-lg:hidden">
				<time dateTime={issue.first_seen} title={formatMoment(issue.first_seen)}>
					{formatAgo(issue.first_seen)}
				</time>
			</Table.Cell>
			<Table.Cell className="whitespace-nowrap text-end">
				<time dateTime={issue.last_seen} title={formatMoment(issue.last_seen)}>
					{formatAgo(issue.last_seen)}
				</time>
			</Table.Cell>
			<Table.Cell className="whitespace-nowrap text-end max-lg:hidden">
				<QuickStatus project={project.id} issue={issue.id} status={issue.status} />
			</Table.Cell>
		</Table.Row>
	);
}
