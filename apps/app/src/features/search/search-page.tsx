/**
 * The Search page (API.md §5.72): how the site did on Google Search, from
 * Search Console's daily read. Clicks, impressions, CTR and average
 * position, weighted by impressions, over the range against the days
 * before; then by query, page, country or device, kept to a term, each
 * query opening the pages it led to and each page the queries that led to
 * it. Search Console's figures end about three days ago, so the days shown
 * end there, the range's length kept. Of pages and queries, never visitors.
 * Once a goal is picked, as the Links page picks one, the Pages tab sets
 * each page's Google organic sessions and the conversions credited to them
 * beside its clicks, joined by the page alone: no query is ever credited.
 * The AI Overviews tab has AI Overviews and AI Mode's own clicks,
 * impressions and CTR against the days before, each day's clicks, and its
 * rows by page or by day: Google gives them no position and no query.
 * The Site audit tab is the deployment's own daily fetch of the site's
 * pages (`site-audit.tsx`), and the Crawlers tab what search crawlers got
 * from the site's own Worker and the pages people found missing
 * (`crawlers.tsx`, §5.49), and the Bing tab Bing Webmaster Tools' weekly
 * figures (`bing.tsx`), and the AI visibility tab whether answer engines
 * cite the site (`ai-visibility.tsx`), each shown whether or not a property
 * is connected.
 */

import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Row, Stack, Text } from "@plovent/ui";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";

import { SubmitOnEnter } from "../../components/bits.tsx";
import { Card, CardTabs, Figures, Kpi, KpiRow } from "../../components/cards.tsx";
import { EventPicker } from "../../components/event-picker.tsx";
import { Panel } from "../../components/panel.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { Sparkline } from "../../components/sparkline.tsx";
import { Wide } from "../../components/slot.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { answer, discovery, eventNames, searchConnections } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { MODELS } from "../attribution/question.ts";
import { PerformanceTable, Withheld } from "./performance-table.tsx";
import { AiVisibility } from "./ai-visibility.tsx";
import { Bing } from "./bing.tsx";
import { Crawlers } from "./crawlers.tsx";
import { SiteAudit } from "./site-audit.tsx";
import {
	AI_NOTE,
	AI_VISIBILITY_TAB,
	AUDIT_TAB,
	BING_TAB,
	CRAWLERS_TAB,
	DOCS,
	dailyClicks,
	dayRows,
	daysSaid,
	headline,
	landingsOf,
	rowLabel,
	SEARCH_TABS,
	type SearchPageSearch,
	type SearchPageTab,
	type SearchTab,
	searchQuestion,
	shortPage,
	WITHHELD,
} from "./search.ts";

const route = getRouteApi("/search");

export function SearchPage() {
	const { data } = useSuspenseQuery(discovery());
	const tab = route.useSearch().tab;
	const auditing = tab === AUDIT_TAB.value;
	return (
		<>
			<PageHeader
				title="Search"
				description="How your site does on Google Search: the queries it showed up for, the pages people landed on, and where it ranked. From Search Console, about three days behind; and what the daily site audit found on your pages."
			>
				{data.features.search_console && !auditing && <RangeChoice />}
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
	const { data: deployment } = useSuspenseQuery(discovery());
	const connections = data?.results ?? [];
	const set = (change: Partial<SearchPageSearch>) => {
		void navigate({ search: (previous) => ({ ...previous, ...change }) });
	};
	if (connections.length === 0) {
		return (
			<>
				<Card title="Search" wide>
					<Nothing
						title="No Search Console property connected"
						description="Connect your site's Search Console property with a service account, and its clicks, impressions and positions are read here each day."
						action={<Link href="/connections">Connect Search Console</Link>}
					/>
				</Card>
				{/* The site audit fetches the site itself: no property needed. */}
				{deployment.features.site_audit && (
					<Card title="Site audit" wide>
						<Asked fallback={<Placeholder height="list" />}>
							<SiteAudit />
						</Asked>
					</Card>
				)}
				{/* What crawlers got is the site's own Worker's count: no property needed either. */}
				{deployment.features.crawls && (
					<Card title="Crawlers" wide>
						<Asked fallback={<Placeholder height="list" />}>
							<Crawlers />
						</Asked>
					</Card>
				)}
				{/* Bing's figures are read with its own key: no property needed. */}
				{deployment.features.bing_webmaster && (
					<Card title="Bing" wide>
						<Asked fallback={<Placeholder height="list" />}>
							<BingTab search={search} set={set} />
						</Asked>
					</Card>
				)}
				{/* Answer engines are asked with the owner's own keys: no property needed. */}
				{deployment.features.ai_visibility && (
					<Card title="AI visibility" wide>
						<Asked fallback={<Placeholder height="list" />}>
							<AiVisibility />
						</Asked>
					</Card>
				)}
			</>
		);
	}
	const property =
		connections.find((one) => one.property === search.property)?.property ??
		[...connections].sort((a, b) => a.created_at - b.created_at)[0]?.property;
	const ownTab =
		search.tab === AUDIT_TAB.value ||
		search.tab === CRAWLERS_TAB.value ||
		search.tab === BING_TAB.value ||
		search.tab === AI_VISIBILITY_TAB.value;
	return (
		<>
			{connections.length > 1 && !ownTab && (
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
			{!ownTab && (
				<Asked fallback={<Placeholder height="kpi" />}>
					<Totals property={property} />
				</Asked>
			)}
			<Breakdown
				property={property}
				search={search}
				set={set}
				audit={deployment.features.site_audit === true}
				crawls={deployment.features.crawls === true}
				bing={deployment.features.bing_webmaster === true}
				aiVisibility={deployment.features.ai_visibility === true}
			/>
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
			<Wide>
				<Text variant="small" tone="muted">
					{`Google Search, ${daysSaid(results.days)}: Search Console's figures end about three days ago.`}
				</Text>
			</Wide>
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
	audit,
	crawls,
	bing,
	aiVisibility,
}: {
	property: string | undefined;
	search: SearchPageSearch;
	set: (change: Partial<SearchPageSearch>) => void;
	/** Whether the deployment runs the daily site audit: its tab shown. */
	audit: boolean;
	/** Whether the deployment reads what crawlers got: its tab shown. */
	crawls: boolean;
	/** Whether the deployment keeps Bing Webmaster Tools connections: its tab shown. */
	bing: boolean;
	/** Whether the deployment runs AI visibility's checks: its tab shown. */
	aiVisibility: boolean;
}) {
	const { stale } = useRange();
	const chosen: SearchPageTab = search.tab ?? "query";
	const [draft, setDraft] = useState<string | null>(null);
	const tabs = (
		<CardTabs
			tabs={[
				...SEARCH_TABS.map(({ value, label }) => ({ value, label })),
				...(audit ? [AUDIT_TAB] : []),
				...(crawls ? [CRAWLERS_TAB] : []),
				...(bing ? [BING_TAB] : []),
				...(aiVisibility ? [AI_VISIBILITY_TAB] : []),
			]}
			value={chosen}
			onChange={(next) => {
				// A term for one tab's rows means nothing to another's.
				setDraft(null);
				set({ tab: next === "query" ? undefined : next, q: undefined, by: undefined });
			}}
		/>
	);
	if (chosen === AUDIT_TAB.value) {
		return (
			<Card title="Site audit" wide aside={tabs}>
				{audit ? (
					<Asked fallback={<Placeholder height="list" />}>
						<SiteAudit />
					</Asked>
				) : (
					<Nothing
						title="The site audit isn't set up here"
						description="This deployment runs no site audit: it needs the ADS object, the AD_READS Workflow and R2 SQL."
					/>
				)}
			</Card>
		);
	}
	if (chosen === CRAWLERS_TAB.value) {
		return (
			<Card title="Crawlers" wide stale={stale} aside={tabs}>
				{crawls ? (
					<Asked fallback={<Placeholder height="list" />}>
						<Crawlers />
					</Asked>
				) : (
					<Nothing
						title="Crawls aren't read here"
						description="This deployment reads no question of what search crawlers got."
					/>
				)}
			</Card>
		);
	}
	if (chosen === BING_TAB.value) {
		return (
			<Card title="Bing" wide stale={stale} aside={tabs}>
				{bing ? (
					<Asked fallback={<Placeholder height="list" />}>
						<BingTab search={search} set={set} />
					</Asked>
				) : (
					<Nothing
						title="Bing isn't read here"
						description="This deployment keeps no Bing Webmaster Tools connection: it needs the ADS object and the AD_READS Workflow."
					/>
				)}
			</Card>
		);
	}
	if (chosen === AI_VISIBILITY_TAB.value) {
		return (
			<Card title="AI visibility" wide stale={stale} aside={tabs}>
				{aiVisibility ? (
					<Asked fallback={<Placeholder height="list" />}>
						<AiVisibility />
					</Asked>
				) : (
					<Nothing
						title="AI visibility isn't run here"
						description="This deployment runs no AI visibility checks: they need the ADS object, the AD_READS Workflow and R2 SQL."
					/>
				)}
			</Card>
		);
	}
	const tab: SearchTab = chosen;
	const byDay = tab === "ai" && search.by === "day";
	return (
		<Card title="Performance" wide stale={stale} aside={tabs}>
			<Stack gap="s">
				<Row gap="m" alignItems="center" flexWrap>
					{!byDay && (
						<SubmitOnEnter search onSubmit={() => set({ q: draft?.trim() || undefined })}>
							<Input
								aria-label={`Search ${tab === "ai" ? "pages" : SEARCH_TABS.find((one) => one.value === tab)?.label.toLowerCase()}`}
								placeholder={
									tab === "page" || tab === "ai"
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
					)}
					{tab === "ai" && (
						<Segmented
							label="AI Overviews' rows"
							value={byDay ? "day" : "page"}
							options={[
								{ value: "page", label: "By page" },
								{ value: "day", label: "By day" },
							]}
							onChange={(next) => set({ by: next === "day" ? "day" : undefined })}
						/>
					)}
					{tab === "page" && (
						<Row gap="xs" alignItems="center">
							<Text variant="small" tone="muted" wrap="nowrap">
								Credit conversions of
							</Text>
							<Asked fallback={<Placeholder height="kpi" />}>
								<GoalPicker
									goal={search.goal ?? null}
									onGoal={(goal) => set({ goal: goal ?? undefined })}
								/>
							</Asked>
						</Row>
					)}
				</Row>
				<Asked fallback={<Placeholder height="list" />}>
					{tab === "ai" ? (
						<AiOverviews term={search.q} byDay={byDay} property={property} />
					) : (
						<Rows
							tab={tab}
							term={search.q}
							goal={tab === "page" ? search.goal : undefined}
							property={property}
							onOpen={(key) =>
								set(
									tab === "query"
										? { query: key, page: undefined }
										: { page: key, query: undefined },
								)
							}
						/>
					)}
				</Asked>
				<Withheld>{tab === "ai" ? AI_NOTE : WITHHELD}</Withheld>
			</Stack>
		</Card>
	);
}

/** The Bing tab's rows, by query or page, kept in the address as the other tabs' are. */
function BingTab({
	search,
	set,
}: {
	search: SearchPageSearch;
	set: (change: Partial<SearchPageSearch>) => void;
}) {
	return (
		<Bing
			by={search.by === "page" ? "page" : "query"}
			term={search.q}
			site={search.site}
			onBy={(by) => set({ by: by === "page" ? "page" : undefined, q: undefined })}
			onTerm={(q) => set({ q })}
			onSite={(site) => set({ site, q: undefined })}
		/>
	);
}

/** The event a page's landings are credited with, picked from the project's own. */
function GoalPicker({
	goal,
	onGoal,
}: {
	goal: string | null;
	onGoal: (goal: string | null) => void;
}) {
	const project = useProject();
	const { data } = useSuspenseQuery(eventNames(project.id));
	return (
		<EventPicker
			// A page view is the visit itself, not what it led to.
			events={data.map((event) => event.name).filter((name) => name !== "$pageview")}
			value={goal}
			label="Conversion event"
			placeholder="Pick an event"
			onChange={onGoal}
			onClear={() => onGoal(null)}
		/>
	);
}

/**
 * AI Overviews and AI Mode's figures: clicks, impressions and CTR against
 * the days before, each day's clicks, and the rows by page (kept to a term)
 * or by day. No position, as Google gives none.
 */
function AiOverviews({
	term,
	byDay,
	property,
}: {
	term: string | undefined;
	byDay: boolean;
	property: string | undefined;
}) {
	const project = useProject();
	const { from } = useRange();
	const { data } = useSuspenseQuery(
		answer(
			project.id,
			searchQuestion(from, {
				scope: "generative_ai",
				dimension: "page",
				...(property ? { property } : {}),
				...(term && !byDay ? { search: term } : {}),
			}),
		),
	);
	const results = data.results;
	if (!results) return null;
	if (results.status !== "ok") {
		return (
			<Nothing
				title={results.status === "not_read" ? "Not read yet" : "Nothing to show"}
				description={results.detail ?? "AI Overviews' figures couldn't be read."}
			/>
		);
	}
	const rows = byDay ? dayRows(results) : results.rows;
	return (
		<Stack gap="m">
			<Figures figures={headline(results)} against="the days before" />
			<Row gap="s" alignItems="center">
				<Sparkline counts={dailyClicks(results)} label="AI Overview clicks each day" />
				<Text variant="small" tone="muted">
					{`Clicks from AI Overviews and AI Mode each day, ${daysSaid(results.days)}`}
				</Text>
			</Row>
			{rows.length === 0 ? (
				<Nothing
					title="None"
					description={
						term && !byDay
							? `No page matching “${term}” was linked from an AI Overview in ${daysSaid(results.days)}.`
							: `No AI Overview or AI Mode answer linked to the site in ${daysSaid(results.days)}.`
					}
				/>
			) : (
				<PerformanceTable
					tab={byDay ? "date" : "ai"}
					rows={rows}
					compared={!byDay && results.previous_days !== null}
					positioned={false}
				/>
			)}
		</Stack>
	);
}

/** The rows of a tab: a query's and a page's searched by the deployment, a country's and a device's here. */
function Rows({
	tab,
	term,
	goal,
	property,
	onOpen,
}: {
	tab: Exclude<SearchTab, "ai">;
	term: string | undefined;
	/** On the Pages tab, the event credited to the pages Google's organic results landed visits on. */
	goal: string | undefined;
	property: string | undefined;
	onOpen: (key: string) => void;
}) {
	const project = useProject();
	const { from } = useRange();
	const searched = tab === "query" || tab === "page";
	const fields = {
		dimension: tab,
		...(property ? { property } : {}),
		...(searched && term ? { search: term } : {}),
	};
	const { data } = useSuspenseQuery(answer(project.id, searchQuestion(from, fields)));
	// The conversions beside the rows, never in their way: the rows show whether or not they answer.
	const credited = useQuery({
		...answer(
			project.id,
			searchQuestion(from, { ...fields, conversion_goal: { event: goal ?? "" } }),
		),
		enabled: goal !== undefined,
		throwOnError: false,
	});
	const results = data.results;
	if (!results) return null;
	if (results.status !== "ok") {
		// Said here too, as AI Overviews' tab says it: an empty card reads as broken.
		return (
			<Nothing
				title={results.status === "not_read" ? "Not read yet" : "Nothing to show"}
				description={results.detail ?? "Search Console's figures couldn't be read."}
			/>
		);
	}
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
	const landing = credited.data?.results?.landing;
	const model = landing ? MODELS[landing.model].label.toLowerCase() : null;
	return (
		<Stack gap="s">
			<PerformanceTable
				tab={tab}
				rows={rows}
				compared={results.previous_days !== null}
				{...(searched ? { onOpen: (row) => row.key !== null && onOpen(row.key) } : {})}
				{...(goal !== undefined
					? { landings: { goal, byPage: landingsOf(credited.data?.results), model } }
					: {})}
			/>
			{goal !== undefined && (
				<Text variant="small" tone="muted" wrap="pretty">
					{`Organic sessions are visits from Google's search results that landed on the page in ${daysSaid(results.days)}, matched by its address without the query string; conversions are those of ${goal} in the same days credited to them${model ? `, ${model}` : ""}, the project's attribution model. A search query is never credited: Google doesn't pass it to the site.`}
				</Text>
			)}
		</Stack>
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
