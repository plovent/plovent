/**
 * After install, the first screen: how many came, from where, to what, on
 * what, how the site does on Google Search, and which AI companies read it.
 * Every figure is a question to the deployment's API (web_overview,
 * web_served, web_stats, a trend, web_vitals, search_performance and
 * web_ai_bots), so each card loads, fails and retries on its own. A page of
 * the Pages card opens the ways to look closer at it, and the Google
 * searches that led to it, where Search Console is connected.
 */

import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Row, Stack, Text } from "@plovent/ui";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

import { ActorList } from "../../components/actors.tsx";
import { BreakdownList, Card, CardTabs, Kpi, KpiRow, Mono } from "../../components/cards.tsx";
import { SearchLink } from "../../components/form-parts.tsx";
import { LineChart } from "../../components/line-chart.tsx";
import { Panel } from "../../components/panel.tsx";
import { RangeChoice } from "../../components/range.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Wide } from "../../components/slot.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import type { Question } from "../../lib/api.ts";
import {
	formatCount,
	formatFigure,
	formatPeriodTitle,
	formatPlural,
	type Interval,
	notesOn,
} from "../../lib/format.ts";
import { answer, discovery, notes } from "../../lib/queries.ts";
import { useProject, useRange } from "../../lib/search.ts";
import { Drill } from "../search/search-page.tsx";
import { SearchCard } from "../search/search-card.tsx";
import { searchQuestion } from "../search/search.ts";
import { AiBotsCard } from "./ai-bots.tsx";
import { FindingsCard } from "./findings.tsx";
import { FirstSteps, useFirstEvent } from "./first-steps.tsx";
import { PageSpeedCard } from "./page-speed.tsx";
import { CHARTED, type Charted, isCharted, label, type WebBreakdown } from "./values.ts";

const route = getRouteApi("/");

const FIGURES: Record<string, { label: string; increaseIsBad?: boolean }> = {
	visitors: { label: "Visitors" },
	views: { label: "Page views" },
	sessions: { label: "Sessions" },
	"session duration": { label: "Session length" },
	"bounce rate": { label: "Bounce rate", increaseIsBad: true },
};

export function Overview() {
	// Before a project's first event the first steps are all there is to show.
	const fresh = useFirstEvent(useProject().id) === false;
	return (
		<>
			<PageHeader title="Overview">{!fresh && <RangeChoice />}</PageHeader>
			<PageBody>
				<FirstSteps />
				{!fresh && <Overviewed />}
			</PageBody>
		</>
	);
}

/** The overview itself: its figures, the visitors line and the breakdowns. */
function Overviewed() {
	const { chart: charted = "visitors", before } = route.useSearch();
	const navigate = route.useNavigate();
	const setCharted = (chart: Charted) =>
		void navigate({
			search: (previous) => ({ ...previous, chart: chart === "visitors" ? undefined : chart }),
		});
	const { data: found } = useQuery(discovery());
	return (
		<>
			<Asked fallback={<KpiPlaceholders />}>
				<Figures charted={charted} onChart={setCharted} />
			</Asked>
			<ChartCard
				charted={charted}
				compared={before !== false}
				onCompare={(on) =>
					void navigate({
						search: (previous) => ({ ...previous, before: on ? undefined : false }),
					})
				}
			/>
			<BreakdownCard
				title="Pages"
				head="Page"
				tabs={[
					{ value: "page", label: "All" },
					{ value: "initial_page", label: "Entry" },
					{ value: "exit_page", label: "Exit" },
				]}
			/>
			<BreakdownCard
				title="Sources"
				head="Source"
				tabs={[
					{ value: "initial_channel_type", label: "Channels" },
					{ value: "initial_referring_domain", label: "Referrers" },
					{ value: "initial_utm_source", label: "UTM" },
				]}
			/>
			<BreakdownCard
				title="Devices"
				head="Device"
				tabs={[
					{ value: "device_type", label: "Type" },
					{ value: "browser", label: "Browser" },
					{ value: "os", label: "OS" },
				]}
			/>
			<BreakdownCard
				title="Places"
				head="Place"
				tabs={[
					{ value: "country", label: "Countries" },
					{ value: "city", label: "Cities" },
					{ value: "language", label: "Languages" },
				]}
			/>
			{/* The cards of one column above are four, so none leaves a hole; these take a row each. */}
			<PageSpeedCard />
			{found?.features.search_console === true && (
				<Wide>
					<SearchCard />
				</Wide>
			)}
			<AiBotsCard />
			<FindingsCard />
		</>
	);
}

/**
 * Every page the site served, counted as a plain number for everyone, a
 * visitor who said no among them (`web_served`), by its own Worker or by
 * Cloudflare, which serves it: beside the page views the analytics
 * counted, so that their gap is seen. Only where the deployment counts
 * them and has some for the range, a range older than Cloudflare keeps
 * among them (`partial`); a single-page app's own navigations, which its
 * server never serves, are not among them.
 */
function ServedKpi() {
	const project = useProject();
	const { from } = useRange();
	const { data: found } = useQuery(discovery());
	const asks = found?.features.web_served === true;
	const { data } = useQuery({
		...answer(project.id, { kind: "web_served", window: { from } }),
		enabled: asks,
	});
	const results = data?.results;
	if (!asks || !results || (results.status !== "ok" && results.status !== "partial")) return null;
	if (results.pages === 0) return null;
	return (
		<Kpi
			label="Pages served, everyone"
			value={formatCount(results.pages)}
			note={servedNote(results.sources)}
		/>
	);
}

/**
 * Where the pages served were counted, said under the number: Cloudflare's
 * count, for a site no Worker counts, leaves in the bots that pass for
 * browsers, which a Worker's screen reads from headers Cloudflare's count
 * doesn't keep. Each host's counter and pages in the tooltip.
 */
function servedNote(
	sources: ReadonlyArray<{ host: string; source: "worker" | "cloudflare"; pages: number }>,
): { text: string; title: string } {
	const title = sources
		.map(
			(one) =>
				`${one.host}: ${formatCount(one.pages)}, ${one.source === "worker" ? "the site's Worker" : "Cloudflare"}`,
		)
		.join("\n");
	const cloudflare = sources.filter((one) => one.source === "cloudflare" && one.pages > 0).length;
	if (cloudflare === 0) return { text: "Counted by the site's Worker", title };
	const text =
		cloudflare === sources.filter((one) => one.pages > 0).length
			? "Cloudflare's count, bots posing as browsers included"
			: "Partly Cloudflare's count, bots posing as browsers included";
	return { text, title };
}

function KpiPlaceholders() {
	return (
		<KpiRow>
			{Object.values(FIGURES).map((figure) => (
				<Kpi
					key={figure.label}
					label={figure.label}
					value={<Placeholder height="kpi" />}
					change={null}
					increaseIsBad={false}
					against=""
				/>
			))}
		</KpiRow>
	);
}

function Figures({ charted, onChart }: { charted: Charted; onChart: (key: Charted) => void }) {
	const project = useProject();
	const { from, long, stale } = useRange();
	const { data } = useSuspenseQuery(
		answer(project.id, { kind: "web_overview", window: { from }, compare: true }),
	);
	const items = data.results ?? [];
	const none = items.every((item) => !item.value);
	return (
		<>
			<KpiRow stale={stale}>
				{items.map((item) => {
					const figure = FIGURES[item.key] ?? { label: item.key };
					return (
						<Kpi
							key={item.key}
							label={figure.label}
							value={formatFigure(item.kind, item.value)}
							change={item.change_from_previous_pct}
							increaseIsBad={item.is_increase_bad ?? figure.increaseIsBad ?? false}
							against={`the ${long} before`}
							{...(isCharted(item.key)
								? { selected: item.key === charted, onSelect: () => onChart(item.key as Charted) }
								: {})}
						/>
					);
				})}
				<ServedKpi />
			</KpiRow>
			{none && (
				<Card title="Nothing yet" wide>
					<Nothing
						title={`No visits in the last ${long}`}
						description="Once your site sends events here, they show up within a few minutes."
						action={<Link href="/install">Install on your site</Link>}
					/>
				</Card>
			)}
		</>
	);
}

/** The trend a figure's chart asks: the range's page views, by its interval, against the range before. */
const lineOf = (charted: Charted, from: string, interval: Interval) =>
	({
		kind: "trend",
		series: [{ event: "$pageview", math: CHARTED[charted].math }],
		interval,
		window: { from },
		compare: true,
	}) satisfies Question<"trend">;

function ChartCard({
	charted,
	compared,
	onCompare,
}: {
	charted: Charted;
	/** Whether the period before is drawn beside this one. */
	compared: boolean;
	onCompare: (on: boolean) => void;
}) {
	const { stale } = useRange();
	const [opened, setOpened] = useState<Period | null>(null);
	return (
		<>
			<Card
				title={CHARTED[charted].label}
				wide
				stale={stale}
				aside={
					<Row gap="s" alignItems="center" flexWrap>
						<Switch label="Compare" size="sm" checked={compared} onCheckedChange={onCompare} />
						<PeriodChoice charted={charted} onOpen={setOpened} />
					</Row>
				}
			>
				<Asked fallback={<Placeholder height="chart" />}>
					<Line charted={charted} compared={compared} onOpen={setOpened} />
				</Asked>
			</Card>
			<PeopleIn opened={opened} onClose={() => setOpened(null)} />
		</>
	);
}

function Line({
	charted,
	compared,
	onOpen,
}: {
	charted: Charted;
	compared: boolean;
	onOpen: (period: Period) => void;
}) {
	const project = useProject();
	const { from, interval, long } = useRange();
	const { label } = CHARTED[charted];
	const question = lineOf(charted, from, interval);
	const { data } = useSuspenseQuery(answer(project.id, question));
	const results = data.results;
	const current = results?.series[0]?.values ?? [];
	const periods = results?.periods ?? [];
	const { data: marked = [] } = useQuery(notes(project.id, periods[0] ?? from));
	return (
		<LineChart
			label={`${label} each ${interval} over the last ${long}${compared ? `, against the ${long} before` : ""}`}
			periods={results?.periods ?? []}
			interval={interval}
			timeZone={data.meta.timezone}
			current={current}
			previous={compared ? results?.previous?.series[0]?.values : undefined}
			format={formatCount}
			currentName={`${label}, the last ${long}`}
			previousName={`The ${long} before`}
			notes={notesOn(periods, marked)}
			pickHint="Click for the people behind it"
			onPick={(i) => {
				const period = periods[i];
				if (period === undefined) return;
				onOpen({ charted, question, period, count: current[i] ?? 0, timeZone: data.meta.timezone });
			}}
		/>
	);
}

/**
 * "Who came on": a period of the chart's picked from a list, as clicking it
 * on the chart does. Only once the chart has its answer: its failure is the
 * chart's to say, once.
 */
function PeriodChoice({ charted, onOpen }: { charted: Charted; onOpen: (period: Period) => void }) {
	const project = useProject();
	const { from, interval } = useRange();
	const question = lineOf(charted, from, interval);
	const { data } = useQuery({ ...answer(project.id, question), enabled: false });
	if (!data?.results?.periods.length) return null;
	const { periods } = data.results;
	const values = data.results?.series[0]?.values ?? [];
	const timeZone = data.meta.timezone;
	// The latest first: the period most often asked about.
	const items = periods
		.map((period, i) => ({
			value: period,
			label: formatPeriodTitle(period, interval, timeZone),
			i,
		}))
		.toReversed();
	return (
		<Select
			aria-label={`See who came in a ${interval}`}
			placeholder={`See who came, by ${interval}`}
			size="sm"
			value={null}
			onValueChange={(next) => {
				const i = periods.indexOf(String(next));
				if (i < 0) return;
				onOpen({
					charted,
					question,
					period: periods[i] as string,
					count: values[i] ?? 0,
					timeZone,
				});
			}}
			items={items.map(({ value, label }) => ({ value, label }))}
		>
			{items.map(({ value, label }) => (
				<Select.Option key={value} value={value}>
					{label}
				</Select.Option>
			))}
		</Select>
	);
}

/** A period of the chart opened: whose figure, which period as the answer gives it, and its count. */
interface Period {
	charted: Charted;
	question: Question<"trend">;
	period: string;
	count: number;
	timeZone: string;
}

/**
 * The people behind a period's figure, each with the recordings of the page
 * views it counts them at: every figure charted is of page views.
 */
function PeopleIn({ opened, onClose }: { opened: Period | null; onClose: () => void }) {
	const { interval } = useRange();
	const label = opened ? CHARTED[opened.charted].label : "";
	const when = opened ? formatPeriodTitle(opened.period, interval, opened.timeZone) : "";
	return (
		<Panel
			open={opened !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={opened ? `${formatCount(opened.count)} ${label.toLowerCase()}, ${when}` : ""}
			description="The people behind them, most page views first, each with the recordings of those page views."
		>
			{opened && (
				<Asked fallback={<Placeholder height="list" />}>
					<ActorList
						question={{ kind: "actors", question: opened.question, period: opened.period }}
						words={{
							seen: (actor) =>
								`${formatCount(actor.events)} ${actor.events === 1 ? "page view" : "page views"}, last`,
							watch: "Watch the latest",
							marked: "Counted here",
						}}
					/>
				</Asked>
			)}
		</Panel>
	);
}

function BreakdownCard({
	title,
	head,
	tabs,
}: {
	title: string;
	head: string;
	tabs: ReadonlyArray<{ value: WebBreakdown; label: string }>;
}) {
	const { stale } = useRange();
	const [by, setBy] = useState<WebBreakdown>(tabs[0]?.value ?? "page");
	return (
		<Card title={title} stale={stale} aside={<CardTabs tabs={tabs} value={by} onChange={setBy} />}>
			<Asked fallback={<Placeholder height="list" />}>
				<Breakdown by={by} head={head} />
			</Asked>
		</Card>
	);
}

function Breakdown({ by, head }: { by: WebBreakdown; head: string }) {
	const project = useProject();
	const { from, long } = useRange();
	// A page opens what else is known of it.
	const [opened, setOpened] = useState<{ path: string; visitors: number } | null>(null);
	const pages = by.endsWith("page");
	const { data } = useSuspenseQuery(
		answer(project.id, { kind: "web_stats", breakdown: by, window: { from }, limit: 8 }),
	);
	const rows = data.results?.rows ?? [];
	if (!rows.length)
		return (
			<Nothing title="None yet" description={`No visits in the last ${long} to break down.`} />
		);
	return (
		<>
			<BreakdownList
				head={[head, "Visitors"]}
				rows={rows.map((row, i) => {
					const text = label(by, row.breakdown_value);
					const shown: ReactNode = pages ? <Mono>{text}</Mono> : text;
					const visitors = row.visitors?.[0] ?? 0;
					return {
						key: `${i}:${text}`,
						label: shown,
						fill: row.fill_fraction ?? 0,
						value: formatCount(visitors),
						...(pages && text.startsWith("/")
							? {
									onPick: () => setOpened({ path: text, visitors }),
									pickLabel: "More about this page",
								}
							: {}),
					};
				})}
			/>
			{pages && <PageOpened opened={opened} long={long} onClose={() => setOpened(null)} />}
		</>
	);
}

/**
 * One page of the site's: its visitors over the range, the ways to look
 * closer at it (where people went from it, how they came to it, recordings
 * of it), and where a Search Console property is connected, the top 20 Google
 * searches that led to it, from its query and page pairs, matched by its
 * path on any host, its query string cut.
 */
function PageOpened({
	opened,
	long,
	onClose,
}: {
	opened: { path: string; visitors: number } | null;
	long: string;
	onClose: () => void;
}) {
	const project = useProject();
	const { from } = useRange();
	// The Search card's own question, so nothing more is asked to know if a property is connected.
	const { data: search } = useQuery({
		...answer(project.id, searchQuestion(from, { dimension: "query", limit: 5 })),
		enabled: false,
	});
	const status = search?.results?.status;
	return (
		<Panel
			open={opened !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={opened?.path ?? ""}
			description={opened ? `${formatPlural(opened.visitors, "visitor")} in the last ${long}.` : ""}
		>
			{opened && (
				<Stack gap="m">
					<Row gap="m" flexWrap>
						<SearchLink to="/paths" search={{ start: opened.path }}>
							Where people go from it
						</SearchLink>
						<SearchLink to="/paths" search={{ end: opened.path }}>
							How people get to it
						</SearchLink>
						<SearchLink to="/replays" search={{ page: opened.path }}>
							Recordings of it
						</SearchLink>
					</Row>
					{status === "ok" && (
						<Stack gap="xs">
							<Text variant="small" tone="muted">
								The Google searches that led to it, from Search Console:
							</Text>
							<Asked fallback={<Placeholder height="list" />}>
								<Drill
									filter={{ path: opened.path }}
									limit={20}
									empty="No Google searches led to this page in Search Console's figures for these days."
								/>
							</Asked>
						</Stack>
					)}
				</Stack>
			)}
		</Panel>
	);
}
