/**
 * After install, the first screen: how many came, from where, to what, on
 * what. Every figure is a question to the deployment's API (web_overview,
 * web_stats and a trend), so each card loads, fails and retries on its own.
 */

import { Link } from "@cloudflare/kumo/components/link";
import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

import { BreakdownList, Card, CardTabs, Kpi, KpiRow, Mono } from "../../components/cards.tsx";
import { LineChart } from "../../components/line-chart.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { formatCount, formatFigure } from "../../lib/format.ts";
import { answer } from "../../lib/queries.ts";
import { DEFAULT_RANGE, RANGES, type Range, useProject, useRange } from "../../lib/search.ts";
import { FirstSteps, useFirstEvent } from "./first-steps.tsx";
import { label, type WebBreakdown } from "./values.ts";

const root = getRouteApi("__root__");

const FIGURES: Record<string, { label: string; increaseIsBad?: boolean }> = {
	visitors: { label: "Visitors" },
	views: { label: "Page views" },
	sessions: { label: "Sessions" },
	"session duration": { label: "Session length" },
	"bounce rate": { label: "Bounce rate", increaseIsBad: true },
};

export function Overview() {
	const navigate = root.useNavigate();
	const asked = root.useSearch().range ?? DEFAULT_RANGE;
	// Before a project's first event the first steps are all there is to show.
	const fresh = useFirstEvent(useProject().id) === false;
	return (
		<>
			<PageHeader title="Overview">
				{!fresh && (
					<Segmented
						label="Range"
						value={asked}
						options={Object.entries(RANGES).map(([value, range]) => ({
							value,
							label: range.label,
						}))}
						onChange={(range) => {
							void navigate({
								search: (previous) => ({
									...previous,
									range: range === DEFAULT_RANGE ? undefined : (range as Range),
								}),
							});
						}}
					/>
				)}
			</PageHeader>
			<PageBody>
				<FirstSteps />
				{!fresh && <Overviewed />}
			</PageBody>
		</>
	);
}

/** The overview itself: its figures, the visitors line and the breakdowns. */
function Overviewed() {
	return (
		<>
			<Asked fallback={<KpiPlaceholders />}>
				<Figures />
			</Asked>
			<VisitorsCard />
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
		</>
	);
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

function Figures() {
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
						/>
					);
				})}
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

function VisitorsCard() {
	const { stale } = useRange();
	return (
		<Card title="Visitors" wide stale={stale}>
			<Asked fallback={<Placeholder height="chart" />}>
				<Visitors />
			</Asked>
		</Card>
	);
}

function Visitors() {
	const project = useProject();
	const { from, interval, long } = useRange();
	const { data } = useSuspenseQuery(
		answer(project.id, {
			kind: "trend",
			series: [{ event: "$pageview", math: "dau" }],
			interval,
			window: { from },
			compare: true,
		}),
	);
	const results = data.results;
	const current = results?.series[0]?.values ?? [];
	return (
		<LineChart
			label={`Visitors each ${interval} over the last ${long}, against the ${long} before`}
			periods={results?.periods ?? []}
			interval={interval}
			timeZone={data.meta.timezone}
			current={current}
			previous={results?.previous?.series[0]?.values}
			format={formatCount}
			currentName="Visitors"
			previousName="Before"
		/>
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
	const { data } = useSuspenseQuery(
		answer(project.id, { kind: "web_stats", breakdown: by, window: { from }, limit: 8 }),
	);
	const rows = data.results?.rows ?? [];
	if (!rows.length)
		return (
			<Nothing title="None yet" description={`No visits in the last ${long} to break down.`} />
		);
	return (
		<BreakdownList
			head={[head, "Visitors"]}
			rows={rows.map((row, i) => {
				const text = label(by, row.breakdown_value);
				const shown: ReactNode = by.endsWith("page") ? <Mono>{text}</Mono> : text;
				return {
					key: `${i}:${text}`,
					label: shown,
					fill: row.fill_fraction ?? 0,
					value: formatCount(row.visitors?.[0] ?? 0),
				};
			})}
		/>
	);
}
