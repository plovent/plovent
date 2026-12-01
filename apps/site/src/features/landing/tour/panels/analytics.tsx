/**
 * The tour's analytics panel: a trend over the example project's week, with
 * this visit's own events counted in today once they land, a funnel that
 * marks the steps this visitor took, and the same question as SQL.
 */

import "../../../../components/dashboard-demo/kumo.css";

import { Badge } from "@cloudflare/kumo/components/badge";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { Text as KumoText } from "@cloudflare/kumo/components/text";
import { useEffect, useState, useSyncExternalStore } from "react";

import { CardHead, FunnelStep } from "../../../../components/dashboard/cards.tsx";
import {
	DashboardBar,
	DashboardMain,
	DashboardProject,
	DashboardShell,
	RollStatus,
} from "../../../../components/dashboard/shell.tsx";
import { TrendChart, TrendLegend } from "../../../../components/tour/analytics-chart.tsx";
import { SqlBlock } from "../../../../components/tour/analytics-sql.tsx";
import { startRecorder } from "../../../../components/tour/replay-recorder.ts";
import { Box, Row, Stack } from "@plovent/ui";
import { live, ROLL_MS } from "../../../../lib/live/live.ts";
import {
	BREAKDOWNS,
	type Breakdown,
	chartData,
	FUNNEL,
	FUNNEL_BASE,
	METRICS,
	type Metric,
	reachedSteps,
	sqlFor,
	week,
} from "./analytics-data.ts";

// The tour's first panel loads as the tour nears the screen: the replay panel's
// recorder starts here, so the replay has the visitor's way into the tour to show.
startRecorder();

const fmt = new Intl.NumberFormat("en");
const pct = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });
const VIEWS = [
	{ value: "chart", label: "Chart" },
	{ value: "sql", label: "SQL" },
];

const useLiveEntries = () =>
	useSyncExternalStore(
		live.subscribe,
		() => live.getSnapshot().entries,
		() => live.getServerSnapshot().entries,
	);

/** When the next roll lands what this visit has sent, as the dashboard demo shows it. */
function RollIndicator({ waiting }: { waiting: number }) {
	const nextRollAt = useSyncExternalStore(
		live.subscribe,
		() => live.getSnapshot().nextRollAt,
		() => 0,
	);
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);
	const left = nextRollAt ? Math.max(0, nextRollAt - now) : ROLL_MS;
	return (
		<RollStatus progress={1 - left / ROLL_MS} seconds={Math.ceil(left / 1000)} waiting={waiting} />
	);
}

export default function AnalyticsPanel() {
	const entries = useLiveEntries();
	const [days] = useState(week);
	const [metric, setMetric] = useState<Metric>("pageviews");
	const [breakdown, setBreakdown] = useState<Breakdown>("none");
	const [view, setView] = useState("chart");

	const landed = entries.filter((e) => e.stage === "landed");
	const waiting = entries.filter((e) => e.stage !== "landed").length;
	const data = chartData(days, metric, breakdown, landed);
	const reached = reachedSteps(entries);
	const metricLabel = METRICS.find((m) => m.value === metric)?.label ?? metric;
	const yours = data.days.at(-1)?.yours ?? 0;

	const change = (next: { metric?: Metric; breakdown?: Breakdown; view?: string }) => {
		const state = { metric, breakdown, view, ...next };
		if (next.metric) setMetric(next.metric);
		if (next.breakdown) setBreakdown(next.breakdown);
		if (next.view) setView(next.view);
		live.capture("tour_chart_changed", state);
	};

	return (
		<DashboardShell>
			<DashboardBar>
				<DashboardProject
					name="Example project"
					badge={<Badge variant="info">Sample data + your visit</Badge>}
				/>
				<RollIndicator waiting={waiting} />
			</DashboardBar>
			<DashboardMain>
				<LayerCard className="col-span-3 max-md:col-span-full">
					<CardHead
						title="Trends · last 7 days"
						aside={
							// Its own event names the change, so autocapture leaves it be: Kumo's Tabs drops the mark.
							<Box as="span" display="contents" data-plovent-no-autocapture>
								<Tabs
									variant="segmented"
									size="sm"
									value={view}
									onValueChange={(value) => change({ view: value })}
									tabs={VIEWS}
								/>
							</Box>
						}
					/>
					<LayerCard.Primary className="flex flex-col gap-3">
						<Box as="span" display="contents" data-plovent-no-autocapture>
							<Row flexWrap gap="s" alignItems="center">
								<Tabs
									variant="segmented"
									size="sm"
									value={metric}
									onValueChange={(value) => change({ metric: value as Metric })}
									tabs={METRICS.map((m) => ({
										value: m.value,
										label: m.value === "tour_tab" ? <code>{m.label}</code> : m.label,
									}))}
								/>
								<Tabs
									variant="segmented"
									size="sm"
									value={breakdown}
									onValueChange={(value) => change({ breakdown: value as Breakdown })}
									tabs={[...BREAKDOWNS]}
								/>
							</Row>
						</Box>
						{view === "sql" ? (
							<Stack gap="s">
								<SqlBlock query={sqlFor(metric, breakdown)} label="The chart's question in SQL" />
								<KumoText variant="secondary" size="sm">
									The same question in SQL, as you could run it on the SQL screen or over{" "}
									<code>/v0/sql</code>. It reads your own tables, in your Cloudflare account.
								</KumoText>
							</Stack>
						) : (
							<Stack gap="s">
								<TrendChart series={data.series} days={data.days} label={metricLabel} />
								<Row flexWrap gap="s" justifyContent="between" alignItems="center">
									<TrendLegend series={data.series} />
									<KumoText variant="secondary" size="sm">
										{yours
											? `Today includes ${fmt.format(yours)} of yours.`
											: "Today counts yours once they land."}
										{waiting ? ` ${fmt.format(waiting)} more on the way.` : ""}
									</KumoText>
								</Row>
							</Stack>
						)}
					</LayerCard.Primary>
				</LayerCard>
				<LayerCard className="col-span-2 max-md:col-span-full">
					<CardHead title="Landing funnel" aside="7 days" />
					<LayerCard.Primary className="flex flex-col gap-3.5">
						{FUNNEL.map((step) => (
							<FunnelStep
								key={step.key}
								label={step.label}
								value={step.share * 100}
								display={`${fmt.format(Math.round(FUNNEL_BASE * step.share))} · ${pct.format(step.share)}`}
								mark={reached.has(step.key) && <Badge variant="success">You</Badge>}
							/>
						))}
						<KumoText variant="secondary" size="sm">
							A step counts once the one before it does. Yours are marked as you take them.
						</KumoText>
					</LayerCard.Primary>
				</LayerCard>
			</DashboardMain>
		</DashboardShell>
	);
}
