/**
 * The dashboard demo, built from Kumo, the component library Cloudflare's own
 * dashboard uses, so it looks the way the real dashboard will. Loaded on its
 * own, after the hero, with the stylesheet of Kumo's component classes.
 */

import "../kumo.css";

import { Badge } from "@cloudflare/kumo/components/badge";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Table } from "@cloudflare/kumo/components/table";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
	CardHead,
	FunnelStep,
	InlineBadge,
	Kpi,
	SeriesLegend,
	StageBadge,
} from "../../../components/dashboard/cards.tsx";
import {
	DashboardBar,
	DashboardBody,
	DashboardMain,
	DashboardNav,
	DashboardProject,
	DashboardShell,
	KpiRow,
	RollStatus,
} from "../../../components/dashboard/shell.tsx";
import { Box } from "../../../components/ui/box.tsx";
import { cx } from "../../../lib/cx.ts";
import { live, ROLL_MS, type LiveEntry } from "../../../lib/live/live.ts";
import { FUNNEL, FUNNEL_BASE, SAMPLE_EVENTS, sampleWeek, type Day } from "../sample-data.ts";

const fmt = new Intl.NumberFormat("en");
const pct = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });
const clock = new Intl.DateTimeFormat("en", {
	hour: "numeric",
	minute: "2-digit",
	second: "2-digit",
});
const weekday = new Intl.DateTimeFormat("en", { weekday: "short" });
const NAV = ["Overview", "Events", "People", "Funnels", "Retention", "Flags", "Decisions", "SQL"];
const RANGES = [
	{ value: "24h", label: "24h" },
	{ value: "7d", label: "7d" },
	{ value: "30d", label: "30d" },
];
const MONO = "whitespace-nowrap font-mono text-xs";

const useLiveEntries = () =>
	useSyncExternalStore(
		live.subscribe,
		() => live.getSnapshot().entries,
		() => live.getServerSnapshot().entries,
	);

/** The width an element is drawn at, so a chart's text stays at its type size. */
const useWidth = <T extends Element>() => {
	const ref = useRef<T>(null);
	const [width, setWidth] = useState(640);
	useEffect(() => {
		if (!ref.current) return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setWidth(Math.max(280, Math.round(entry.contentRect.width)));
		});
		observer.observe(ref.current);
		return () => observer.disconnect();
	}, []);
	return [ref, width] as const;
};

function RollIndicator({ entries }: { entries: readonly LiveEntry[] }) {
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
		<RollStatus
			progress={1 - left / ROLL_MS}
			seconds={Math.ceil(left / 1000)}
			waiting={entries.filter((e) => e.stage !== "landed").length}
		/>
	);
}

function TrendChart({ days, yours }: { days: readonly Day[]; yours: number }) {
	const [ref, width] = useWidth<SVGSVGElement>();
	const W = width;
	const H = W < 480 ? 180 : 220;
	const pad = { l: 44, r: 12, t: 22, b: 28 };
	const step = 10_000;
	const top = Math.ceil((Math.max(...days.map((d) => d.views + d.custom)) * 1.1) / step) * step;
	const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / top);
	const bw = (W - pad.l - pad.r) / days.length;
	const ticks = Array.from({ length: top / step + 1 }, (_, i) => i * step);
	return (
		<svg
			ref={ref}
			className="block w-full overflow-visible"
			viewBox={`0 0 ${W} ${H}`}
			height={H}
			// oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a chart drawn inline is an image to a screen reader, and an <img> can't draw it
			role="img"
			aria-label="Events per day for the last seven days"
		>
			{ticks.map((v) => (
				<g key={v}>
					<line className="chart-grid" x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} />
					<text className="chart-axis" x={pad.l - 8} y={y(v) + 4} textAnchor="end">
						{v ? `${v / 1000}k` : "0"}
					</text>
				</g>
			))}
			{days.map((d, i) => {
				const x = pad.l + i * bw + bw * 0.18;
				const w = bw * 0.64;
				const mine = d.partial ? yours : 0;
				return (
					<g key={d.date.getTime()}>
						<rect
							className={cx("fill-series-1", d.partial && "opacity-50")}
							x={x}
							y={y(d.views)}
							width={w}
							height={y(0) - y(d.views)}
							rx="3"
						/>
						<rect
							className={cx("fill-series-2", d.partial && "opacity-50")}
							x={x}
							y={y(d.views + d.custom)}
							width={w}
							height={y(d.views) - y(d.views + d.custom)}
							rx="3"
						/>
						{mine > 0 && (
							<text
								className="fill-stage-landed font-sans text-xs font-semibold"
								x={x + w / 2}
								y={y(d.views + d.custom) - 8}
								textAnchor="middle"
							>
								+{mine} yours
							</text>
						)}
						<text className="chart-axis" x={x + w / 2} y={H - 8} textAnchor="middle">
							{d.partial ? "Today" : weekday.format(d.date)}
						</text>
					</g>
				);
			})}
		</svg>
	);
}

export default function Demo() {
	const entries = useLiveEntries();
	const [days] = useState(() => sampleWeek());
	const [range, setRange] = useState("7d");
	const [now] = useState(() => Date.now());
	const landed = entries.filter((e) => e.stage === "landed");
	const total = days.reduce((n, d) => n + d.views + d.custom, 0) + landed.length;
	const todayViews = (days[6]?.views ?? 0) + landed.filter((e) => e.event === "$pageview").length;
	const reached: Record<(typeof FUNNEL)[number]["key"], boolean> = {
		viewed: true,
		dashboard: entries.some(
			(e) => e.event === "section_viewed" && e.properties.section === "dashboard",
		),
		acted: entries.some((e) => e.event === "cta_clicked" || e.event === "code_copied"),
	};
	const mine = [...entries].reverse().slice(0, 6);

	return (
		<DashboardShell>
			<DashboardBar>
				<DashboardProject
					name="Example project"
					badge={<Badge variant="info">Sample data</Badge>}
				/>
				{/* Its own event names the range, so autocapture leaves it be: Kumo's Tabs drops the mark. */}
				<Box as="span" display="contents" data-plovent-no-autocapture>
					<Tabs
						variant="segmented"
						size="sm"
						value={range}
						onValueChange={(value) => {
							setRange(value);
							live.capture("dashboard_range_changed", { range: value });
						}}
						tabs={RANGES}
					/>
				</Box>
				<RollIndicator entries={entries} />
			</DashboardBar>
			<DashboardBody
				nav={
					<DashboardNav
						label="Dashboard"
						items={NAV}
						current="Overview"
						href="#dashboard"
						onSelect={(tab, event) => {
							event.preventDefault();
							live.capture("dashboard_tab_clicked", { tab }, event.currentTarget);
						}}
					/>
				}
			>
				<DashboardMain>
					<KpiRow>
						<Kpi
							label="Events, 7 days"
							value={fmt.format(total)}
							note={`${fmt.format(landed.length)} of them yours`}
						/>
						<Kpi label="Pageviews today" value={fmt.format(todayViews)} note="so far" />
						<Kpi
							label="Your events landed"
							value={fmt.format(landed.length)}
							note={landed.length ? "in the table, queryable" : "waiting for the first roll"}
						/>
					</KpiRow>
					<LayerCard className="col-span-3 max-md:col-span-full">
						<CardHead
							title="Events per day"
							aside={
								<SeriesLegend
									series={[
										{ label: "Pageviews", color: 1 },
										{ label: "Custom", color: 2 },
									]}
								/>
							}
						/>
						<LayerCard.Primary>
							<TrendChart days={days} yours={landed.length} />
						</LayerCard.Primary>
					</LayerCard>
					<LayerCard className="col-span-2 col-start-4 row-start-2 max-md:col-span-full max-md:col-start-auto max-md:row-start-auto">
						<CardHead title="Landing funnel" aside="7 days" />
						<LayerCard.Primary className="flex flex-col gap-3.5">
							{FUNNEL.map((step) => (
								<FunnelStep
									key={step.key}
									label={step.label}
									value={step.share * 100}
									display={`${fmt.format(Math.round(FUNNEL_BASE * step.share))} · ${pct.format(step.share)}`}
									mark={reached[step.key] && <Badge variant="success">You</Badge>}
								/>
							))}
						</LayerCard.Primary>
					</LayerCard>
					<LayerCard className="col-span-full">
						<CardHead title="Latest events" aside="Yours are marked" />
						<LayerCard.Primary className="overflow-x-auto">
							<Table>
								<Table.Header variant="compact">
									<Table.Row>
										<Table.Head>Event</Table.Head>
										<Table.Head>Path</Table.Head>
										<Table.Head>Where</Table.Head>
										<Table.Head>Time</Table.Head>
										<Table.Head>State</Table.Head>
									</Table.Row>
								</Table.Header>
								<Table.Body>
									{mine.map((e) => (
										<Table.Row key={e.id} variant="selected">
											<Table.Cell className={MONO}>
												<InlineBadge variant="success">You</InlineBadge> {e.event}
											</Table.Cell>
											<Table.Cell>
												{typeof e.properties.$pathname === "string" ? e.properties.$pathname : "/"}
											</Table.Cell>
											<Table.Cell>This browser</Table.Cell>
											<Table.Cell>{clock.format(e.recordedAt)}</Table.Cell>
											<Table.Cell>
												<StageBadge stage={e.stage} />
											</Table.Cell>
										</Table.Row>
									))}
									{SAMPLE_EVENTS.slice(0, Math.max(3, 8 - mine.length)).map(
										([event, path, city], i) => (
											<Table.Row key={`${event}-${city}`}>
												<Table.Cell className={MONO}>{event}</Table.Cell>
												<Table.Cell>{path}</Table.Cell>
												<Table.Cell>{city}</Table.Cell>
												<Table.Cell>
													{clock.format(now - (i + 1) * 47_000 - i * i * 9000)}
												</Table.Cell>
												<Table.Cell>
													<StageBadge stage="landed" />
												</Table.Cell>
											</Table.Row>
										),
									)}
								</Table.Body>
							</Table>
						</LayerCard.Primary>
					</LayerCard>
				</DashboardMain>
			</DashboardBody>
		</DashboardShell>
	);
}
