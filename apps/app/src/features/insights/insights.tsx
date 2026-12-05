/**
 * The project's saved insights (API.md §5.28), whoever saved them, a person
 * or an agent: each by name and kind, how many dashboards it is on, and
 * when it last changed; searched by PostHog's search over names,
 * descriptions and tags. And a new one of each kind.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";

import { Breaks, OnPhone } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { insights } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { kindOf, nameOf } from "./saved.ts";

/** A new insight of each kind the app asks. */
export const NEW = [
	{ to: "/trends", label: "Trends" },
	{ to: "/funnels", label: "Funnel" },
	{ to: "/retention", label: "Retention" },
	{ to: "/paths", label: "Paths" },
	{ to: "/sql", label: "SQL" },
] as const;

export function Insights() {
	const navigate = useNavigate();
	const [search, setSearch] = useState("");
	const asked = useDeferredValue(search.trim());
	return (
		<>
			<PageHeader
				title="Insights"
				description="Questions saved, to come back to and put on dashboards."
			>
				<Row gap="xs" alignItems="center" flexWrap>
					<Text variant="small" tone="muted">
						New:
					</Text>
					{NEW.map((kind) => (
						<Button
							key={kind.to}
							size="sm"
							variant="secondary"
							onClick={() => void navigate({ to: kind.to, search: (previous) => previous })}
						>
							{kind.label}
						</Button>
					))}
				</Row>
			</PageHeader>
			<PageBody>
				<Card
					title="Saved insights"
					wide
					stale={asked !== search.trim()}
					aside={
						<Input
							aria-label="Search the insights"
							placeholder="Search"
							size="sm"
							className="w-56"
							value={search}
							onChange={(event) => setSearch(event.target.value)}
						/>
					}
				>
					<Asked fallback={<Placeholder height="list" />}>
						<InsightTable search={asked} />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

function InsightTable({ search }: { search: string }) {
	const project = useProject();
	const { data } = useSuspenseQuery(insights(project.id, search));
	if (!data.length) {
		return search ? (
			<Nothing title="None match" description={`No saved insight matches “${search}”.`} />
		) : (
			<Nothing
				title="No insights yet"
				description="Ask a trend, retention, paths or SQL, and save it: it is listed here."
			/>
		);
	}
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Insight</Table.Head>
					<Table.Head className="max-sm:hidden">Kind</Table.Head>
					<Table.Head className="text-end max-md:hidden">Dashboards</Table.Head>
					<Table.Head className="whitespace-nowrap text-end">Changed</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{data.map((insight) => (
					<Table.Row key={insight.id}>
						<Table.Cell className="max-w-0 w-1/2 max-sm:w-full">
							<Stack gap="2xs" minWidth="0">
								<Text weight="medium">
									<Link href={`/insights/${insight.id}`}>
										<Breaks>{nameOf(insight)}</Breaks>
									</Link>
								</Text>
								{insight.description && (
									<Text variant="small" tone="muted" wrap="pretty">
										{insight.description}
									</Text>
								)}
								<OnPhone>
									<Badge variant="secondary">{kindOf(insight)}</Badge>
								</OnPhone>
							</Stack>
						</Table.Cell>
						<Table.Cell className="max-sm:hidden">
							<Badge variant="secondary">{kindOf(insight)}</Badge>
						</Table.Cell>
						<Table.Cell className="text-end tabular-nums max-md:hidden">
							{insight.dashboard_tiles.length || "–"}
						</Table.Cell>
						<Table.Cell className="whitespace-nowrap text-end">
							<time dateTime={insight.updated_at} title={formatMoment(insight.updated_at)}>
								{formatAgo(insight.updated_at)}
							</time>
						</Table.Cell>
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}
