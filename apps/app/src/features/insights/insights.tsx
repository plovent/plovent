/**
 * The project's saved insights (API.md §5.28), whoever saved them, a person
 * or an agent: each by name and kind, how many dashboards it is on, and
 * when it last changed; cut to a kind, ordered, and searched by PostHog's search over names,
 * descriptions and tags. And a new one of each kind.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";

import { Breaks, OnPhone } from "../../components/bits.tsx";
import { Card } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { formatAgo, formatMoment, formatPlural } from "../../lib/format.ts";
import { insights } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import {
	type InsightsSearch,
	kindOf,
	LISTED_KINDS,
	listed,
	nameOf,
	type Sort,
	SORTS,
} from "./saved.ts";

const route = getRouteApi("/insights/");

/** The kind's choice for every kind. */
const EVERY = "all";
const KIND_CHOICES = {
	[EVERY]: "Every kind",
	...Object.fromEntries(LISTED_KINDS.map((kind) => [kind, kind])),
};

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
	const cut = route.useSearch();
	const set = (change: Partial<InsightsSearch>) =>
		void navigate({ to: "/insights", search: (previous) => ({ ...previous, ...change }) });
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
						<Row gap="xs" alignItems="center" flexWrap>
							<Choice
								quiet
								label="Kind"
								value={cut.kind ?? EVERY}
								choices={KIND_CHOICES}
								onChange={(kind) => set({ kind: kind === EVERY ? undefined : kind })}
							/>
							<Choice
								quiet
								label="Order"
								value={cut.sort ?? "changed"}
								choices={SORTS}
								onChange={(sort) => set({ sort: sort === "changed" ? undefined : (sort as Sort) })}
							/>
							<Input
								aria-label="Search the insights"
								placeholder="Search"
								size="sm"
								className="w-56"
								value={search}
								onChange={(event) => setSearch(event.target.value)}
							/>
						</Row>
					}
				>
					<Asked fallback={<Placeholder height="list" />}>
						<InsightTable search={asked} cut={cut} onEvery={() => set({ kind: undefined })} />
					</Asked>
				</Card>
			</PageBody>
		</>
	);
}

function InsightTable({
	search,
	cut,
	onEvery,
}: {
	search: string;
	cut: InsightsSearch;
	onEvery: () => void;
}) {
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
	const shown = listed(data, cut);
	if (!shown.length) {
		return (
			<Nothing
				title={`No insight of this kind${search ? " matches" : ""}`}
				description={`None of the ${formatPlural(data.length, "insight")} ${search ? "found" : "saved"} is of the kind “${cut.kind}”.`}
				action={
					<Button size="sm" variant="secondary" onClick={onEvery}>
						Show every kind
					</Button>
				}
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
				{shown.map((insight) => (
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
