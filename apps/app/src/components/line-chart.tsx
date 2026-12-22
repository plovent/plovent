/**
 * The line chart, drawn by TanStack Charts in the look of Kumo's
 * TimeseriesChart (Cloudflare's dashboard charts): its palette and axis
 * greys, dashed grid, tick stubs, a 2px line over a fading fill, a rule and
 * dots where the pointer rests, and Kumo's tooltip beside the pointer. A
 * period can be picked, by a click or from the keyboard, where a screen opens
 * something of it.
 *
 * Its colours come from Kumo itself (vite.config.ts reads them as the app is
 * built), so a Kumo update recolours it. The rest
 * is copied from Kumo's chart code; kumo-chart.test.tsx records what Kumo asks
 * of ECharts and fails when an update changes it, to be copied across here.
 */

import { areaY, defineChart, dot, lineY, whenFocused } from "@tanstack/charts";
import { crosshair } from "@tanstack/charts/crosshair";
import { decorative } from "@tanstack/charts/mark/decorative";
import { Chart } from "@tanstack/charts/react/tooltip";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { tooltip } from "@tanstack/charts/tooltip";

import "virtual:kumo-chart.css";

import {
	alignedBefore,
	formatPeriod,
	formatPeriodTitle,
	type Interval,
	startsDay,
} from "../lib/format.ts";

interface Row {
	i: number;
	value: number;
	/** Where it's drawn: its value, or the chart's top where the period before runs past it. */
	at: number;
	series: string;
}

/** How many times this period's peak the period before's may be before it is cut off at the top. */
const TOWERS = 4;

/**
 * Where the period before is cut off, where its peak would flatten this
 * period to the axis: a little over this period's own peak. None where the
 * two share a scale, or this period has nothing to flatten.
 */
export function cutAt(current: readonly number[], before: readonly number[]): number | null {
	const peak = Math.max(0, ...current);
	return peak > 0 && Math.max(0, ...before) > peak * TOWERS ? peak * 1.25 : null;
}

/** Kumo's `gradient`: the series colour at 40% at the top, gone at the bottom. */
const FILL = "chart-fill";

/** Kumo's x axis asks ECharts for five splits; this lands on as many labels. */
const X_TICKS = 5;

/** The steps a time axis takes between labels, in periods, as ECharts rounds them. */
const STEPS: Record<Interval, number[]> = {
	hour: [1, 2, 3, 4, 6, 12, 24],
	day: [1, 2, 3, 7, 14, 30],
	week: [1, 2, 4, 8, 13],
	month: [1, 2, 3, 6, 12],
};

/** Below this many, a count's axis marks each whole number, as Kumo's minimum interval of 1 does. */
const FEW = 5;

const HEIGHT = 240;

const NO_NOTES: readonly { i: number; text: string }[] = [];

/**
 * This period's line over a fill, and the period before's dashed, with both
 * figures where the pointer rests, and a legend under them. Where the period
 * before towers over this one it is cut short, and the legend says
 * how high it went. A tail counted live, not yet in the tables, is dotted
 * from where the solid line ends.
 */
export function LineChart({
	periods,
	interval,
	timeZone,
	current,
	previous,
	format,
	label,
	currentName,
	previousName,
	notes = NO_NOTES,
	onPick,
	pickHint,
	provisionalFrom,
}: {
	/** Each period's start. */
	periods: readonly string[];
	interval: Interval;
	/** The zone the periods were counted in. */
	timeZone: string;
	current: readonly number[];
	previous?: readonly number[] | undefined;
	format: (n: number) => string;
	/** What the chart shows, for a screen reader. */
	label: string;
	currentName: string;
	/** The earlier series' name, where there is one. */
	previousName?: string;
	/** The project's annotations, each on the period it falls in: marked under it, and said where the pointer rests. */
	notes?: readonly { i: number; text: string }[];
	/**
	 * A period clicked, or Enter or Space on it from the keyboard (arrows move
	 * between them): its index. The period's, whichever line is nearer, as
	 * the tooltip gathers both.
	 */
	onPick?: (i: number) => void;
	/** Said under each period's figures, and to a screen reader, where one can be picked. */
	pickHint?: string;
	/**
	 * The first period whose count is provisional: counted as it arrived, not
	 * yet in the tables, so it may change. Its line is dotted, from the period
	 * before. None where every count is the tables'.
	 */
	provisionalFrom?: number;
}) {
	const titles = periods.map((period) => formatPeriodTitle(period, interval, timeZone));
	const earlier = alignedBefore(previous, current.length);
	const cut = cutAt(current, earlier);
	// A new definition redraws the chart; the React Compiler keeps this one while its inputs hold.
	const definition = (() => {
		const n = current.length;
		// Among hours, a day's start is named by its date, in bold, as Kumo's time axis does.
		const bold =
			interval === "hour"
				? [...periods.keys()].filter((i) => startsDay(periods[i] ?? "", timeZone))
				: [];
		const labels = periods.map((period, i) =>
			bold.includes(i)
				? formatPeriodTitle(period, "day", timeZone)
				: formatPeriod(period, interval, timeZone),
		);
		const now = current.map((value, i) => ({ i, value, at: value, series: currentName }));
		const tail = provisionalFrom !== undefined && provisionalFrom < n ? provisionalFrom : n;
		const solid = now.filter((row) => row.i < tail);
		const dotted = tail < n ? now.filter((row) => row.i >= Math.max(0, tail - 1)) : [];
		// By place from the start, however many periods the one before has: one more or fewer is
		// still drawn.
		const before = earlier.map((value, i) => ({
			i,
			value,
			at: cut === null ? value : Math.min(value, cut),
			series: previousName ?? "Before",
		}));
		const steps = STEPS[interval];
		const step = steps.find((each) => each >= (n - 1) / X_TICKS) ?? steps.at(-1) ?? 1;
		// Labels fall on whole steps from the first day's start, so none crowds it.
		const from = (bold[0] ?? 0) % step;
		const ticks = [...labels.keys()].filter((i) => i >= from && (i - from) % step === 0);
		const all = [...current, ...before.map((row) => row.at)];
		const top = Math.max(0, ...all);
		const whole =
			all.every(Number.isInteger) && top < FEW
				? Array.from({ length: Math.max(1, Math.ceil(top)) + 1 }, (_, i) => i)
				: undefined;
		const y = (row: Row) => row.at;
		const marked = [...new Set(notes.map((note) => note.i))].map((i) => ({ i, value: 0 }));
		return defineChart({
			marks: [
				// Each annotated period, marked on the axis.
				decorative(dot(marked, { x: "i", y: "value", r: 4, fill: "var(--chart-before)" })),
				// The fill isn't something to point at: the pointer finds the lines.
				decorative(areaY(now, { x: "i", y1: 0, y2: y, fill: `url(#${FILL})` })),
				decorative(
					lineY(before, {
						x: "i",
						y,
						stroke: "var(--chart-before)",
						strokeWidth: 2,
						strokeDasharray: "8 4",
						lineCap: "butt",
						lineJoin: "miter",
					}),
				),
				decorative(
					lineY(solid, {
						x: "i",
						y,
						stroke: "var(--chart-1)",
						strokeWidth: 2,
						lineCap: "butt",
						lineJoin: "miter",
					}),
				),
				// The live tail, dotted: counted as it arrived, not yet in the tables.
				decorative(
					lineY(dotted, {
						x: "i",
						y,
						stroke: "var(--chart-1)",
						strokeWidth: 2,
						strokeDasharray: "2 4",
						lineCap: "round",
						lineJoin: "round",
					}),
				),
				// What the pointer finds: both series in one mark, so a period gathers both figures.
				dot([...before, ...now], { id: "periods", x: "i", y, z: "series", r: 0 }),
				crosshair({ x: { stroke: "var(--chart-axis)", strokeOpacity: 0.3 }, y: false }),
				whenFocused(dot(before, { x: "i", y, r: 3, fill: "var(--chart-before)" }), { match: "x" }),
				whenFocused(dot(now, { x: "i", y, r: 3, fill: "var(--chart-1)" }), { match: "x" }),
			],
			scales: {
				x: {
					scale: scaleLinear,
					axis: {
						line: false,
						ticks: {
							values: ticks,
							size: 5,
							padding: 8,
							line: { stroke: "var(--chart-axis)", strokeOpacity: 1 },
							format: (i) => labels[i] ?? "",
						},
						tickLabels: {
							fontSize: 12,
							fontWeight: ({ value }) => (bold.includes(value) ? 700 : 400),
							// Kumo's `hideOverlap` (2.19 on): a label that would crowd its neighbour goes.
							thin: { minGap: 12, keep: bold },
						},
					},
				},
				y: {
					scale: scaleLinear,
					nice: true,
					grid: { stroke: "var(--chart-grid)", strokeOpacity: 1, strokeDasharray: "4 2" },
					axis: {
						line: false,
						ticks: {
							size: 5,
							padding: 15,
							line: { stroke: "var(--chart-axis)", strokeOpacity: 1 },
							...(whole && { values: whole }),
							format,
						},
						tickLabels: { fontSize: 12 },
					},
				},
			},
			margin: { top: 12, right: 24 },
			gradients: [
				{
					id: FILL,
					x1: 0,
					y1: 0,
					x2: 0,
					y2: 1,
					stops: [
						{ offset: 0, color: "var(--chart-1)", opacity: 0.4 },
						{ offset: 1, color: "var(--chart-1)", opacity: 0 },
					],
				},
			],
			theme: { foreground: "var(--chart-axis)", muted: "var(--chart-axis)" },
			focus: "group-x",
			maxFocusDistance: Number.POSITIVE_INFINITY,
			focusRing: false,
			tooltip: {
				use: tooltip,
				className: "chart-tooltip",
				anchor: "pointer",
				placement: ["bottom-right", "bottom-left", "top-right", "top-left"],
				offset: 12,
				sticky: false,
			},
		});
	})();

	const chart = (
		<Chart
			className={onPick ? "chart cursor-pointer" : "chart"}
			definition={definition}
			height={HEIGHT}
			ariaLabel={label}
			{...(onPick && pickHint
				? { ariaDescription: `${pickHint}. Arrow keys move between periods; Enter picks one.` }
				: {})}
			{...(onPick
				? {
						onSelect: (point: { datum: Row } | null) => {
							if (point) onPick(point.datum.i);
						},
					}
				: {})}
			renderTooltipBody={({ points }) => {
				const at = points[0]?.datum.i;
				const rows = [...points].sort((a, b) => b.datum.value - a.datum.value);
				const said = notes.filter((note) => note.i === at);
				return (
					<div className="max-w-xs min-w-37.5 rounded-lg bg-kumo-base p-2 shadow-md outline-1 outline-kumo-line">
						<div className="mb-1 text-xs font-semibold text-kumo-default">
							{at === undefined ? "" : titles[at]}
						</div>
						{said.slice(0, 3).map((note) => (
							<div key={note.text} className="mb-1 line-clamp-3 text-xs text-kumo-default">
								{note.text}
							</div>
						))}
						{said.length > 3 && (
							<div className="mb-1 text-xs text-kumo-subtle">and {said.length - 3} more</div>
						)}
						{rows.map((point) => (
							<div
								key={point.datum.series}
								className="flex items-center justify-between gap-4 py-0.5"
							>
								<div className="flex min-w-0 items-center gap-2">
									<span
										className={`size-3 shrink-0 rounded-full ${point.datum.series === currentName ? "bg-chart-1" : "bg-chart-before"}`}
									/>
									<span className="truncate text-xs font-medium text-kumo-default">
										{point.datum.series}
									</span>
								</div>
								<span className="shrink-0 text-xs font-semibold text-kumo-default">
									{format(point.datum.value)}
								</span>
							</div>
						))}
						{onPick && pickHint && <div className="mt-1 text-xs text-kumo-subtle">{pickHint}</div>}
					</div>
				);
			}}
		/>
	);
	if (earlier.length === 0) return chart;
	return (
		<div className="flex flex-col gap-2">
			{chart}
			<ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-kumo-subtle">
				<li className="flex items-center gap-2">
					<span className="w-5 shrink-0 border-t-2 border-chart-1" aria-hidden />
					{currentName}
				</li>
				<li className="flex items-center gap-2">
					<span className="w-5 shrink-0 border-t-2 border-dashed border-chart-before" aria-hidden />
					{previousName ?? "Before"}
					{cut !== null && `, cut short here: it peaked at ${format(Math.max(...earlier))}`}
				</li>
			</ul>
		</div>
	);
}
