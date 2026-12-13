/**
 * The Search page (API.md §5.72): how the site did on Google Search, from
 * Search Console's daily read. Clicks, impressions, CTR and average
 * position, weighted by impressions, over the range against the days
 * before; then by query, page, country or device, kept to a term, each
 * query opening the pages it led to and each page the queries that led to
 * it. Search Console's figures end about three days ago, so the days shown
 * end there, the range's length kept. Of pages and queries, never visitors.
 */

import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { SubmitOnEnter } from "../../components/bits.tsx";
import { Card, CardTabs, Kpi, KpiRow } from "../../components/cards.tsx";
import { Panel } from "../../components/panel.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Wide } from "../../components/slot.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { answer, discovery, searchConnections } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { PerformanceTable, Withheld } from "./performance-table.tsx";
import {
	DOCS,
	daysSaid,
	headline,
	rowLabel,
	SEARCH_TABS,
	type SearchPageSearch,
	type SearchTab,
	searchQuestion,
	shortPage,
	WITHHELD,
} from "./search.ts";

const route = getRouteApi("/search");

export function SearchPage() {
	const { data } = useSuspenseQuery(discovery());
	return (
		<>
			<PageHeader
				title="Search"
				description="How your site does on Google Search: the queries it showed up for, the pages people landed on, and where it ranked. From Search Console, about three days behind."
			>
				{data.features.search_console && <RangeChoice />}
			</PageHeader>
			<PageBody>
				{data.features.search_console ? (
					<Asked fallback={<Placeholder height="list" />}>
						<Searched />
					</Asked>
				) : (
					<Card title="Search" wide>
						<Nothing
							title="Search Console isn't set up here"
							description="This deployment binds no ADS object, which keeps Search Console's connections."
						/>
					</Card>
				)}
			</PageBody>
		</>
	);
}

/** Where the project has a property connected: its figures; else how to connect one. */
function Searched() {
	const project = useProject();
	const search = route.useSearch();
	const navigate = route.useNavigate();
	const { data } = useSuspenseQuery(searchConnections(project.id));
	const connections = data?.results ?? [];
	if (connections.length === 0) {
		return (
			<Card title="Search" wide>
				<Nothing
					title="No Search Console property connected"
					description="Connect your site's Search Console property with a service account, and its clicks, impressions and positions are read here each day."
					action={<Link href="/connections">Connect Search Console</Link>}
				/>
			</Card>
		);
	}
	const property =
		connections.find((one) => one.property === search.property)?.property ??
		[...connections].sort((a, b) => a.created_at - b.created_at)[0]?.property;
	const set = (change: Partial<SearchPageSearch>) => {
		void navigate({ search: (previous) => ({ ...previous, ...change }) });
	};
	return (
		<>
			{connections.length > 1 && (
				<Wide>
					<Select
						label="Property"
						size="sm"
						value={property ?? null}
						onValueChange={(next) => {
							if (typeof next === "string")
								set({ property: next, query: undefined, page: undefined });
						}}
						items={connections.map((one) => ({ value: one.property, label: one.property }))}
					>
						{connections.map((one) => (
							<Select.Option key={one.id} value={one.property}>
								{one.property}
							</Select.Option>
						))}
					</Select>
				</Wide>
			)}
			<Asked fallback={<Placeholder height="kpi" />}>
				<Totals property={property} />
			</Asked>
			<Breakdown property={property} search={search} set={set} />
			<Opened property={property} search={search} set={set} />
		</>
	);
}

/** The headline figures over the days read, against the days before. */
function Totals({ property }: { property: string | undefined }) {
	const project = useProject();
	const { from, stale } = useRange();
	const { data } = useSuspenseQuery(
		answer(
			project.id,
			searchQuestion(from, { dimension: "date", limit: 1, ...(property ? { property } : {}) }),
		),
	);
	const results = data.results;
	if (!results || results.status !== "ok") {
		return (
			<Card title="Search" wide>
				<Nothing
					title={results?.status === "not_read" ? "Not read yet" : "Nothing to show"}
					description={results?.detail ?? "Search Console's figures couldn't be read."}
				/>
			</Card>
		);
	}
	const against = `the ${daysLong(results.days)} before`;
	return (
		<>
			<KpiRow stale={stale}>
				{headline(results).map((figure) => (
					<Kpi
						key={figure.key}
						label={figure.label}
						value={figure.value}
						change={figure.change}
						increaseIsBad={figure.increaseIsBad}
						against={against}
					/>
				))}
			</KpiRow>
			<Text variant="small" tone="muted">
				{`Google Search, ${daysSaid(results.days)}: Search Console's figures end about three days ago.`}
			</Text>
		</>
	);
}

/** How many days a span is, said: "7 days". */
function daysLong(days: { from: string; to: string } | null) {
	if (!days) return "days";
	const n = Math.round((Date.parse(days.to) - Date.parse(days.from)) / 86_400_000) + 1;
	return n === 1 ? "day" : `${n} days`;
}

function Breakdown({
	property,
	search,
	set,
}: {
	property: string | undefined;
	search: SearchPageSearch;
	set: (change: Partial<SearchPageSearch>) => void;
}) {
	const { stale } = useRange();
	const tab: SearchTab = search.tab ?? "query";
	const [draft, setDraft] = useState<string | null>(null);
	return (
		<Card
			title="Performance"
			wide
			stale={stale}
			aside={
				<CardTabs
					tabs={SEARCH_TABS.map(({ value, label }) => ({ value, label }))}
					value={tab}
					onChange={(next) => {
						// A term for one tab's rows means nothing to another's.
						setDraft(null);
						set({ tab: next === "query" ? undefined : next, q: undefined });
					}}
				/>
			}
		>
			<Stack gap="s">
				<SubmitOnEnter search onSubmit={() => set({ q: draft?.trim() || undefined })}>
					<Input
						aria-label={`Search ${SEARCH_TABS.find((one) => one.value === tab)?.label.toLowerCase()}`}
						placeholder={
							tab === "page"
								? "Search pages, then Enter"
								: tab === "query"
									? "Search queries, then Enter"
									: "Search, then Enter"
						}
						size="sm"
						maxLength={200}
						className="w-72 max-w-full"
						value={draft ?? search.q ?? ""}
						onChange={(event) => setDraft(event.target.value)}
					/>
				</SubmitOnEnter>
				<Asked fallback={<Placeholder height="list" />}>
					<Rows
						tab={tab}
						term={search.q}
						property={property}
						onOpen={(key) =>
							set(
								tab === "query" ? { query: key, page: undefined } : { page: key, query: undefined },
							)
						}
					/>
				</Asked>
				<Withheld>{WITHHELD}</Withheld>
			</Stack>
		</Card>
	);
}

/** The rows of a tab: a query's and a page's searched by the deployment, a country's and a device's here. */
function Rows({
	tab,
	term,
	property,
	onOpen,
}: {
	tab: SearchTab;
	term: string | undefined;
	property: string | undefined;
	onOpen: (key: string) => void;
}) {
	const project = useProject();
	const { from } = useRange();
	const searched = tab === "query" || tab === "page";
	const { data } = useSuspenseQuery(
		answer(
			project.id,
			searchQuestion(from, {
				dimension: tab,
				...(property ? { property } : {}),
				...(searched && term ? { search: term } : {}),
			}),
		),
	);
	const results = data.results;
	if (!results || results.status !== "ok") return null;
	const lowered = term?.toLowerCase();
	const rows =
		searched || !lowered
			? results.rows
			: results.rows.filter((row) => rowLabel(tab, row.key).toLowerCase().includes(lowered));
	if (rows.length === 0) {
		return (
			<Nothing
				title="None"
				description={
					term
						? `Nothing matches “${term}” in ${daysSaid(results.days)}.`
						: `No searches showed the site in ${daysSaid(results.days)}.`
				}
			/>
		);
	}
	return (
		<PerformanceTable
			tab={tab}
			rows={rows}
			compared={results.previous_days !== null}
			{...(searched ? { onOpen: (row) => row.key !== null && onOpen(row.key) } : {})}
		/>
	);
}

/** A query opened, with the pages it led to; a page opened, with the queries that led to it. */
function Opened({
	property,
	search,
	set,
}: {
	property: string | undefined;
	search: SearchPageSearch;
	set: (change: Partial<SearchPageSearch>) => void;
}) {
	const open = search.query !== undefined || search.page !== undefined;
	return (
		<Panel
			open={open}
			onOpenChange={(next) => {
				if (!next) set({ query: undefined, page: undefined });
			}}
			title={search.query ?? (search.page ? shortPage(search.page) : "")}
			description={
				search.query ? "The pages this query led to." : "The queries that led to this page."
			}
		>
			{open && (
				<Asked fallback={<Placeholder height="list" />}>
					<Drill
						filter={
							search.query !== undefined ? { query: search.query } : { page: search.page as string }
						}
						property={property}
					/>
				</Asked>
			)}
		</Panel>
	);
}

/**
 * A query's pages, or a page's queries, by its address or by its path on
 * any host: from `search_analytics_by_query_page`, the first table to reach
 * Google's daily cap, so a large site's tail may be missing.
 */
export function Drill({
	filter,
	property,
	limit,
	empty,
}: {
	filter: { query: string } | { page: string } | { path: string };
	property?: string | undefined;
	limit?: number;
	/** What's said where there are none. */
	empty?: string;
}) {
	const project = useProject();
	const { from } = useRange();
	const byQuery = "query" in filter;
	const { data } = useSuspenseQuery(
		answer(
			project.id,
			searchQuestion(from, {
				dimension: byQuery ? "page" : "query",
				...filter,
				...(property ? { property } : {}),
				...(limit ? { limit } : {}),
			}),
		),
	);
	const results = data.results;
	if (!results) return null;
	if (results.status !== "ok") {
		return (
			<Text variant="small" tone="muted">
				{results.detail}
			</Text>
		);
	}
	if (results.rows.length === 0) {
		return (
			<Text variant="small" tone="muted" wrap="pretty">
				{empty ??
					`None in ${daysSaid(results.days)}: Google keeps only the busiest pairs of query and page.`}
			</Text>
		);
	}
	return (
		<Stack gap="s">
			<PerformanceTable
				tab={byQuery ? "page" : "query"}
				rows={results.rows}
				compared={results.previous_days !== null}
			/>
			<Text variant="small" tone="muted" wrap="pretty">
				{`${daysSaid(results.days)}. Google keeps only the busiest pairs of query and page, so these add up to less than the ${byQuery ? "query's" : "page's"} own figures. `}
				<Link href={DOCS} target="_blank" rel="noreferrer">
					What Search Console leaves out
				</Link>
			</Text>
		</Stack>
	);
}
