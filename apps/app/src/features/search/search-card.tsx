/**
 * The Overview's Search card (API.md §5.72): Google Search's clicks,
 * impressions, CTR and average position, weighted by impressions, over the
 * range against the days before, each day's clicks, and the top five
 * queries and pages. Search Console's figures end about three days ago, so
 * the card says the day they end on. A line says AI Overviews and AI Mode's
 * clicks and impressions where Google reports any. Where no property is
 * connected, a line saying where to connect one.
 */

import { Link } from "@cloudflare/kumo/components/link";
import { Row, Stack, Text } from "@plovent/ui";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";

import { BreakdownList, Card, Figures, Mono, Pair } from "../../components/cards.tsx";
import { SearchLink } from "../../components/form-parts.tsx";
import { Sparkline } from "../../components/sparkline.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import { formatCount } from "../../lib/format.ts";
import { answer, discovery } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import {
	dailyClicks,
	formatCtr,
	formatSearchDay,
	headline,
	type SearchRow,
	searchQuestion,
	shortPage,
} from "./search.ts";

/** Rows each list shows. */
const TOP = 5;

export function SearchCard() {
	const { stale } = useRange();
	const { data } = useSuspenseQuery(discovery());
	// A deployment that keeps no Search Console connections has none to ask: no card.
	if (!data.features.search_console) return null;
	return (
		<Card title="Search" stale={stale} aside={<Link href="/search">All search</Link>}>
			<Asked fallback={<Placeholder height="list" />}>
				<Searched />
			</Asked>
		</Card>
	);
}

function Searched() {
	const project = useProject();
	const { from } = useRange();
	const { data } = useSuspenseQuery(
		answer(project.id, searchQuestion(from, { dimension: "query", limit: TOP })),
	);
	const results = data.results;
	if (!results || results.status === "not_configured") return null;
	if (results.status === "not_connected") {
		return (
			<Text variant="small" tone="muted" wrap="pretty">
				See the Google searches that bring people here, and where the site ranks for them.{" "}
				<Link href="/connections">Connect Search Console</Link>
			</Text>
		);
	}
	if (results.status !== "ok" || !results.days) {
		return (
			<Text variant="small" tone="muted" wrap="pretty">
				{results.detail}
			</Text>
		);
	}
	return (
		<Stack gap="m">
			<Figures figures={headline(results)} against="the days before" />
			<Row gap="s" alignItems="center">
				<Sparkline counts={dailyClicks(results)} label="Clicks each day" />
				<Text variant="small" tone="muted">
					{`Clicks each day, to ${formatSearchDay(results.days.to)}`}
				</Text>
			</Row>
			<AiLine />
			<Pair>
				<Top head="Query" rows={results.rows} />
				<Asked fallback={<Placeholder height="kpi" />}>
					<TopPages />
				</Asked>
			</Pair>
		</Stack>
	);
}

/**
 * AI Overviews and AI Mode's clicks and impressions over the same days, in
 * a line, where Google reports any; nothing while it's asked or where it
 * can't be read, so the card never waits on it.
 */
function AiLine() {
	const project = useProject();
	const { from } = useRange();
	const { data } = useQuery({
		...answer(
			project.id,
			searchQuestion(from, {
				scope: "generative_ai",
				dimension: "date",
				limit: 1,
				compare: false,
			}),
		),
		throwOnError: false,
	});
	const totals = data?.results?.status === "ok" ? data.results.totals : null;
	if (!totals || totals.impressions === 0) return null;
	return (
		<Text variant="small" tone="muted" wrap="pretty">
			{`AI Overviews and AI Mode: ${formatCount(totals.clicks)} ${totals.clicks === 1 ? "click" : "clicks"} from ${formatCount(totals.impressions)} ${totals.impressions === 1 ? "impression" : "impressions"} (${formatCtr(totals.ctr)} CTR). `}
			<SearchLink to="/search" search={{ tab: "ai" }}>
				AI Overviews
			</SearchLink>
		</Text>
	);
}

function TopPages() {
	const project = useProject();
	const { from } = useRange();
	const { data } = useSuspenseQuery(
		answer(project.id, searchQuestion(from, { dimension: "page", limit: TOP, compare: false })),
	);
	return <Top head="Page" rows={data.results?.rows ?? []} />;
}

function Top({ head, rows }: { head: "Query" | "Page"; rows: readonly SearchRow[] }) {
	if (rows.length === 0) {
		return (
			<Text variant="small" tone="muted">
				{head === "Query" ? "No queries yet." : "No pages yet."}
			</Text>
		);
	}
	const most = Math.max(1, ...rows.map((row) => row.clicks));
	return (
		<BreakdownList
			head={[head, "Clicks"]}
			rows={rows.map((row, i) => ({
				key: `${i}:${row.key}`,
				label: head === "Page" ? <Mono>{shortPage(row.key ?? "")}</Mono> : (row.key ?? ""),
				fill: row.clicks / most,
				value: formatCount(row.clicks),
			}))}
		/>
	);
}
