/**
 * The project's experiments (API.md §5.39): each one's status, its flag,
 * its split, and when it started.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";

import { Card } from "../../components/cards.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { experiments } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { StatusBadge } from "./status.tsx";

export function Experiments() {
	return (
		<>
			<PageHeader title="Experiments" />
			<PageBody>
				<Card title="Experiments" wide>
					<Asked fallback={<Placeholder height="list" />}>
						<ExperimentTable />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

function ExperimentTable() {
	const project = useProject();
	const { data } = useSuspenseQuery(experiments(project.id));
	const shown = data.filter((experiment) => !experiment.archived && !experiment.deleted);
	if (!shown.length) {
		return (
			<Nothing
				title="No experiments yet"
				description="A connected agent runs them, within your project's limits."
				action={
					<Link href="https://plovent.com/docs/agents" target="_blank" rel="noreferrer">
						Connect an agent
					</Link>
				}
			/>
		);
	}
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Experiment</Table.Head>
					<Table.Head>Status</Table.Head>
					<Table.Head className="max-md:hidden">Split</Table.Head>
					<Table.Head className="whitespace-nowrap text-end">Started</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{shown.map((experiment) => (
					<Table.Row key={experiment.id}>
						<Table.Cell className="max-w-0 w-1/2">
							<Stack gap="2xs" minWidth="0">
								<Text weight="medium">
									<Link href={`/experiments/${experiment.id}`}>{experiment.name}</Link>
								</Text>
								<Text variant="small" tone="muted">
									<code>{experiment.feature_flag_key}</code>
								</Text>
							</Stack>
						</Table.Cell>
						<Table.Cell>
							<StatusBadge status={experiment.status} />
						</Table.Cell>
						<Table.Cell className="max-md:hidden">
							<Text variant="small">
								{experiment.variants.map((v) => `${v.key} ${v.rollout_percentage}%`).join(", ")}
							</Text>
						</Table.Cell>
						<Table.Cell className="whitespace-nowrap text-end">
							{experiment.start_date ? (
								<time dateTime={experiment.start_date} title={formatMoment(experiment.start_date)}>
									{formatAgo(experiment.start_date)}
								</time>
							) : (
								<Badge variant="secondary">Not started</Badge>
							)}
						</Table.Cell>
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}
