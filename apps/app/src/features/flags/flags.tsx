/**
 * The project's feature flags (FLAGS.md): each on or off, whom it serves
 * what, in a line, and when it last changed.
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
import { flags } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { summaryOf } from "./rules.ts";

export function Flags() {
	return (
		<>
			<PageHeader title="Flags" />
			<PageBody>
				<Card title="Feature flags" wide>
					<Asked fallback={<Placeholder height="list" />}>
						<FlagTable />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

function FlagTable() {
	const project = useProject();
	const { data } = useSuspenseQuery(flags(project.id));
	if (!data.length) {
		return (
			<Nothing
				title="No flags yet"
				description="A connected agent makes them, within your project's limits."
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
					<Table.Head>Flag</Table.Head>
					<Table.Head>Status</Table.Head>
					<Table.Head className="max-md:hidden">Serves</Table.Head>
					<Table.Head className="whitespace-nowrap text-end">Changed</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{data.map((flag) => (
					<Table.Row key={flag.id}>
						<Table.Cell className="max-w-0 w-1/3">
							<Stack gap="2xs" minWidth="0">
								<Text weight="medium">
									<Link href={`/flags/${flag.key}`}>
										<code>{flag.key}</code>
									</Link>
								</Text>
								{flag.name && (
									<Text variant="small" tone="muted" wrap="pretty">
										{flag.name}
									</Text>
								)}
							</Stack>
						</Table.Cell>
						<Table.Cell>
							<Badge variant={flag.active ? "success" : "secondary"}>
								{flag.active ? "On" : "Off"}
							</Badge>
						</Table.Cell>
						<Table.Cell className="max-md:hidden">
							<Text variant="small" wrap="pretty">
								{summaryOf(flag)}
							</Text>
						</Table.Cell>
						<Table.Cell className="whitespace-nowrap text-end">
							<time dateTime={flag.updated_at} title={formatMoment(flag.updated_at)}>
								{formatAgo(flag.updated_at)}
							</time>
						</Table.Cell>
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}
