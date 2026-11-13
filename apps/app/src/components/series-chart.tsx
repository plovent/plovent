/**
 * A chart of several series over the same periods, in the look of the line
 * chart (line-chart.tsx), Kumo's: lines, each in the next of Kumo's six
 * series colours, the period before's dashed in its line's; or bars, stacked
 * by period. Labels are given, so the x axis may be dates or "Week 3". The
 * tooltip lists each series at the period the pointer rests on, largest
 * first.
 */

import { barY, defineChart, dot, lineY, whenFocused } from "@tanstack/charts";
import { crosshair } from "@tanstack/charts/crosshair";
import { decorative } from "@tanstack/charts/mark/decorative";
import { Chart } from "@tanstack/charts/react/tooltip";
import { scaleBand } from "@tanstack/charts/scales/band";
import { scaleLinear } from "@tanstack/charts/scales/linear";
import { tooltip } from "@tanstack/charts/tooltip";
import type { CSSProperties } from "react";

import "virtual:kumo-chart.css";

import { alignedBefore } from "../lib/format.ts";

/** Kumo's palette has six series colours: a seventh line takes the first's again. */
export const COLOURS = 6;

/** A series' colour, by its place among the lines. */
export const colourOf = (i: number) => `var(--chart-${(i % COLOURS) + 1})`;

/** A series' dot of colour, as its chart draws it: faint for its period before. */
export function Swatch({ line, faint = false }: { line: number; faint?: boolean }) {
	return (
		<span
			className={`swatch size-3 shrink-0 rounded-full ${faint ? "opacity-50" : ""}`}
			style={{ "--swatch": colourOf(line) } as CSSProperties}
			aria-hidden
		/>
	);
}

/** A series' letter, A for the first, in its colour, as a formula names it. */
export function SeriesLetter({ line }: { line: number }) {
	return (
		<span
			className="swatch flex size-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold text-white"
			style={{ "--swatch": colourOf(line) } as CSSProperties}
			aria-hidden
		>
			{String.fromCharCode(65 + line)}
		</span>
	);
}

export interface ChartSeries {
	name: string;
	values: readonly number[];
	/** The period before's, drawn dashed, where there is one. */
	previous?: readonly number[] | undefined;
}

interface Row {
	i: number;
	value: number;
	/** Its series, by place among those given. */
	line: number;
	series: string;
	colour: string;
	before: boolean;
}

const HEIGHT = 260;
/** About as many labels as the line chart's axis takes. */
const X_TICKS = 6;
/** Rows a tooltip lists, the largest: more is a table's job, below the chart. */
const TOOLTIP_ROWS = 8;

export function SeriesChart({
	labels,
	titles = labels,
	series,
	kind = "line",
	format,
	label,
	onPick,
	pickHint,
}: {
	/** Each period's label on the axis. */
	labels: readonly string[];
	/** Each period's in full, heading the tooltip. */
	titles?: readonly string[];
	series: readonly ChartSeries[];
	kind?: "line" | "bar";
	format: (n: number) => string;
	/** What the chart shows, for a screen reader. */
	label: string;
	/**
	 * A point clicked, or Enter or Space on it from the keyboard: its series,
	 * by place, and its period. Not a period before's.
	 */
	onPick?: (line: number, i: number) => void;
	/** Said under the tooltip's figures, and to a screen reader, where a point can be picked. */
	pickHint?: string;
}) {
	// A new definition redraws the chart; the React Compiler keeps this one while its inputs hold.
	const definition = seriesDefinition({ labels, series, kind, format });
	return (
		<Chart
			className={onPick ? "chart cursor-pointer" : "chart"}
			definition={definition}
			height={HEIGHT}
			ariaLabel={label}
			{...(onPick && pickHint
				? { ariaDescription: `${pickHint}. Arrow keys move between points; Enter picks one.` }
				: {})}
			{...(onPick
				? {
						onSelect: (point: { datum: Row } | null) => {
							if (point && !point.datum.before) onPick(point.datum.line, point.datum.i);
						},
					}
				: {})}
			renderTooltipBody={({ points }) => {
				const at = points[0]?.datum.i;
				const shown = [...points].sort((a, b) => b.datum.value - a.datum.value);
				return (
					<div className="max-w-xs min-w-37.5 rounded-lg bg-kumo-base p-2 shadow-md outline-1 outline-kumo-line">
						<div className="mb-1 text-xs font-semibold text-kumo-default">
							{at === undefined ? "" : titles[at]}
						</div>
						{shown.slice(0, TOOLTIP_ROWS).map((point) => (
							<div
								key={point.datum.series}
								className="flex items-center justify-between gap-4 py-0.5"
							>
								<div className="flex min-w-0 items-center gap-2">
									<Swatch line={point.datum.line} faint={point.datum.before} />
									<span className="truncate text-xs font-medium text-kumo-default">
										{point.datum.series}
									</span>
								</div>
								<span className="shrink-0 text-xs font-semibold text-kumo-default">
									{format(point.datum.value)}
								</span>
							</div>
						))}
						{shown.length > TOOLTIP_ROWS && (
							<div className="mt-1 text-xs text-kumo-subtle">
								and {shown.length - TOOLTIP_ROWS} more
							</div>
						)}
						{onPick && pickHint && <div className="mt-1 text-xs text-kumo-subtle">{pickHint}</div>}
					</div>
				);
			}}
		/>
	);
}

/** The chart's definition: its marks and scales, apart from React, so a test can draw it. */
export function seriesDefinition({
	labels,
	series,
	kind,
	format,
}: {
	labels: readonly string[];
	series: readonly ChartSeries[];
	kind: "line" | "bar";
	format: (n: number) => string;
}) {
	const n = labels.length;
	const rows = series.flatMap((one, s) => [
		...one.values.map((value, i): Row => ({
			i,
			value,
			line: s,
			series: one.name,
			colour: colourOf(s),
			before: false,
		})),
		// By place from the start, however many periods the one before has.
		...(kind === "line" && one.previous
			? alignedBefore(one.previous, n).map((value, i): Row => ({
					i,
					value,
					line: s,
					series: `${one.name} (before)`,
					colour: colourOf(s),
					before: true,
				}))
			: []),
	]);
	const step = Math.max(1, Math.ceil(n / X_TICKS));
	const ticks = [...labels.keys()].filter((i) => i % step === 0);
	const y = (row: Row) => row.value;
	const tickLabel = (i: number) => labels[i] ?? "";
	// Each line, and its period before's, with the dots the pointer's period shows on them.
	const lines =
		kind === "line"
			? series.flatMap((one, s) =>
					[false, true].flatMap((before) => {
						const own = rows.filter(
							(row) => row.series === (before ? `${one.name} (before)` : one.name),
						);
						return [
							decorative(
								lineY(own, {
									x: "i",
									y,
									stroke: colourOf(s),
									strokeWidth: 2,
									...(before ? { strokeDasharray: "6 4" } : {}),
									lineCap: "butt",
									lineJoin: "miter",
								}),
							),
							whenFocused(dot(own, { x: "i", y, r: 3, fill: colourOf(s) }), { match: "x" }),
						];
					}),
				)
			: [];
	return defineChart({
		marks:
			kind === "line"
				? [
						// What the pointer finds: every series in one mark, so a period gathers them all.
						dot(rows, { id: "periods", x: "i", y, z: "series", r: 0 }),
						crosshair({ x: { stroke: "var(--chart-axis)", strokeOpacity: 0.3 }, y: false }),
						...lines,
					]
				: [
						barY(rows, {
							id: "periods",
							x: (row: Row) => String(row.i),
							y,
							z: "series",
							fill: (row: Row) => row.colour,
							inset: 1,
						}),
					],
		scales: {
			x:
				kind === "line"
					? {
							scale: scaleLinear,
							axis: {
								line: false,
								ticks: {
									values: ticks,
									size: 5,
									padding: 8,
									line: { stroke: "var(--chart-axis)", strokeOpacity: 1 },
									format: tickLabel,
								},
								tickLabels: { fontSize: 12, thin: { minGap: 12 } },
							},
						}
					: {
							scale: () =>
								scaleBand()
									.domain([...labels.keys()].map(String))
									.padding(0.2),
							axis: {
								line: false,
								ticks: {
									values: ticks.map(String),
									size: 5,
									padding: 8,
									line: { stroke: "var(--chart-axis)", strokeOpacity: 1 },
									format: (i: string) => tickLabel(Number(i)),
								},
								tickLabels: { fontSize: 12, thin: { minGap: 12 } },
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
						format,
					},
					tickLabels: { fontSize: 12 },
				},
			},
		},
		margin: { top: 12, right: 24 },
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
}
