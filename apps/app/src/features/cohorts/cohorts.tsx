/**
 * The project's cohorts (FLAGS.md §5): named groups of people, dynamic by
 * their properties and what they did, or static, the people added by hand.
 * Flags and questions name them. Made here by a person who may
 * (`cohort:write`).
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Breaks, OnPhone } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { Find, holds } from "../../components/list-tools.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { mayChange } from "../../lib/api.ts";
import { formatAgo, formatCount, formatMoment } from "../../lib/format.ts";
import { cohorts as cohortsQuery } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";

const DOCS = "https://plovent.com/docs/analytics#people-and-cohorts";

export function Cohorts() {
	const navigate = useNavigate();
	const [typed, setTyped] = useState("");
	return (
		<>
			<PageHeader
				title="Cohorts"
				description="Named groups of people, by who they are and what they did, or added by hand. Flags and questions name them."
			>
				{mayChange("cohort:write") && (
					<Button
						size="sm"
						variant="primary"
						icon={<PlusIcon />}
						onClick={() => void navigate({ to: "/cohorts/new", search: (previous) => previous })}
					>
						New cohort
					</Button>
				)}
			</PageHeader>
			<PageBody>
				<Card
					title="Cohorts"
					wide
					aside={
						<Find
							label="Search cohorts by name or description"
							placeholder="Name or description"
							value={typed}
							onChange={setTyped}
						/>
					}
				>
					<Asked fallback={<Placeholder height="list" />}>
						<CohortTable typed={typed} />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

function CohortTable({ typed }: { typed: string }) {
	const project = useProject();
	const { data } = useSuspenseQuery(cohortsQuery(project.id));
	if (!data.length)
		return (
			<Nothing
				title="No cohorts yet"
				description="A cohort is people by their properties or what they did, such as everyone on the pro plan, or who signed up in the last 30 days."
				action={
					<Link href={DOCS} target="_blank" rel="noreferrer">
						How cohorts work
					</Link>
				}
			/>
		);
	const sorted = data
		.filter((cohort) => holds(typed, cohort.name, cohort.description))
		.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
	if (!sorted.length)
		return (
			<Nothing title="No cohort matches" description="None has that in its name or description." />
		);
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Cohort</Table.Head>
					<Table.Head className="max-sm:hidden">Kind</Table.Head>
					<Table.Head className="text-end max-sm:hidden">People</Table.Head>
					<Table.Head className="whitespace-nowrap text-end">Changed</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{sorted.map((cohort) => (
					<Table.Row key={cohort.id}>
						<Table.Cell className="max-w-0 w-full">
							<Stack gap="2xs" minWidth="0">
								<Text weight="medium">
									<Link href={`/cohorts/${cohort.id}`}>
										<Breaks>{cohort.name}</Breaks>
									</Link>
								</Text>
								{cohort.description && (
									<Text variant="small" tone="muted" wrap="pretty">
										{cohort.description}
									</Text>
								)}
								<OnPhone>
									<Row gap="xs" alignItems="center">
										<Badge variant="secondary">{cohort.is_static ? "Static" : "Dynamic"}</Badge>
										{cohort.count !== null && (
											<Text variant="small" tone="muted">
												{cohort.count === 1 ? "1 person" : `${formatCount(cohort.count)} people`}
											</Text>
										)}
									</Row>
								</OnPhone>
							</Stack>
						</Table.Cell>
						<Table.Cell className="max-sm:hidden">
							<Badge variant="secondary">{cohort.is_static ? "Static" : "Dynamic"}</Badge>
						</Table.Cell>
						<Table.Cell className="text-end tabular-nums max-sm:hidden">
							{cohort.count === null ? <Text tone="muted">–</Text> : formatCount(cohort.count)}
						</Table.Cell>
						<Table.Cell className="whitespace-nowrap text-end">
							<time dateTime={cohort.updated_at} title={formatMoment(cohort.updated_at)}>
								{formatAgo(cohort.updated_at)}
							</time>
						</Table.Cell>
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}
