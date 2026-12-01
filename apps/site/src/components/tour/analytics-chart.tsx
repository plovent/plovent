/**
 * The analytics panel's trend: a week of stacked bars, one stack a series,
 * with a tooltip on the day the pointer is over and the visitor's own events
 * marked on today. Drawn at its real width, so its text stays at type size.
 */

import { type PointerEvent, useEffect, useRef, useState } from "react";

import { cx } from "@plovent/ui";

export interface TrendSeries {
	readonly key: string;
	readonly label: string;
	readonly tone: 1 | 2 | 3 | 4;
}

export interface TrendDay {
	readonly date: Date;
	readonly partial: boolean;
	readonly values: readonly number[];
	readonly yours: number;
	readonly yourSeries: number | null;
}

const FILL = {
	1: "fill-series-1",
	2: "fill-series-2",
	3: "fill-storage",
	4: "fill-line-strong",
} as const;
const SWATCH = {
	1: "bg-series-1",
	2: "bg-series-2",
	3: "bg-storage",
	4: "bg-line-strong",
} as const;

const fmt = new Intl.NumberFormat("en");
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const weekday = new Intl.DateTimeFormat("en", { weekday: "short" });
const longDay = new Intl.DateTimeFormat("en", { weekday: "long", month: "short", day: "numeric" });

/** The width an element is drawn at. */
const useWidth = <T extends Element>(fallback: number) => {
	const ref = useRef<T>(null);
	const [width, setWidth] = useState(fallback);
	useEffect(() => {
		if (!ref.current) return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setWidth(Math.max(260, Math.round(entry.contentRect.width)));
		});
		observer.observe(ref.current);
		return () => observer.disconnect();
	}, []);
	return [ref, width] as const;
};

/** A round step for the axis: 1, 2 or 5 of a power of ten. */
const niceStep = (span: number) => {
	const raw = span / 4;
	const power = 10 ** Math.floor(Math.log10(raw));
	const unit = raw / power;
	return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power;
};

export function TrendChart({
	series,
	days,
	label,
}: {
	series: readonly TrendSeries[];
	days: readonly TrendDay[];
	/** What it counts, for a screen reader's summary. */
	label: string;
}) {
	const [ref, W] = useWidth<SVGSVGElement>(640);
	const [active, setActive] = useState<number | null>(null);
	const H = W < 480 ? 200 : 236;
	const pad = { l: 40, r: 8, t: 26, b: 26 };
	const totals = days.map((d) => d.values.reduce((a, b) => a + b, 0));
	const step = niceStep(Math.max(1, ...totals) * 1.08);
	const top = Math.ceil((Math.max(1, ...totals) * 1.08) / step) * step;
	const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / top);
	const bw = (W - pad.l - pad.r) / Math.max(1, days.length);
	const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);

	const onMove = (event: PointerEvent<SVGSVGElement>) => {
		const box = event.currentTarget.getBoundingClientRect();
		const x = ((event.clientX - box.left) / box.width) * W;
		const i = Math.floor((x - pad.l) / bw);
		setActive(i >= 0 && i < days.length ? i : null);
	};

	const summary = `${label} per day for the last seven days: ${days
		.map(
			(d, i) =>
				`${d.partial ? "today so far" : weekday.format(d.date)} ${fmt.format(totals[i] ?? 0)}`,
		)
		.join(", ")}.`;

	const tip = active === null ? null : days[active];
	const tipRows = tip
		? [
				...series.map((s, i) => ({
					key: s.key,
					label: s.label,
					tone: s.tone,
					value: tip.values[i] ?? 0,
				})),
				...(series.length > 1
					? [{ key: "total", label: "Total", tone: null, value: totals[active ?? 0] ?? 0 }]
					: []),
			]
		: [];
	const tipW = 172;
	const tipH = 30 + tipRows.length * 18 + (tip?.yours ? 18 : 0);
	const barX = active === null ? 0 : pad.l + active * bw;
	const tipX = Math.min(Math.max(4, barX + bw / 2 - tipW / 2), W - tipW - 4);
	const tipY = 4;

	return (
		<svg
			ref={ref}
			className="block w-full touch-pan-y overflow-visible"
			viewBox={`0 0 ${W} ${H}`}
			height={H}
			// oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a chart drawn inline is an image to a screen reader, and an <img> can't draw it
			role="img"
			aria-label={summary}
			onPointerMove={onMove}
			onPointerDown={onMove}
			onPointerLeave={() => setActive(null)}
		>
			{ticks.map((v) => (
				<g key={v}>
					<line className="chart-grid" x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} />
					<text className="chart-axis" x={pad.l - 8} y={y(v) + 4} textAnchor="end">
						{v ? compact.format(v) : "0"}
					</text>
				</g>
			))}
			{active !== null && (
				<rect
					className="fill-raised"
					x={pad.l + active * bw + 2}
					y={pad.t - 6}
					width={bw - 4}
					height={H - pad.t - pad.b + 6}
					rx="4"
				/>
			)}
			{days.map((d, i) => {
				const x = pad.l + i * bw + bw * 0.2;
				const w = bw * 0.6;
				let base = 0;
				return (
					<g key={d.date.getTime()}>
						{d.values.map((v, s) => {
							const from = base;
							base += v;
							const tone = series[s]?.tone ?? 1;
							return (
								<rect
									key={series[s]?.key ?? s}
									className={cx(FILL[tone], d.partial && "opacity-55")}
									x={x}
									y={y(from + v)}
									width={w}
									height={Math.max(0, y(from) - y(from + v))}
									rx="2.5"
								/>
							);
						})}
						{d.yours > 0 && (
							<text
								className="fill-stage-landed font-sans text-label font-semibold"
								x={x + w / 2}
								y={y(base) - 8}
								textAnchor="middle"
							>
								{bw < 64 ? `+${d.yours}` : `+${d.yours} yours`}
							</text>
						)}
						<text className="chart-axis" x={x + w / 2} y={H - 6} textAnchor="middle">
							{d.partial ? "Today" : weekday.format(d.date)}
						</text>
					</g>
				);
			})}
			{tip && (
				<g className="pointer-events-none" transform={`translate(${tipX} ${tipY})`}>
					<rect className="fill-page stroke-line-strong" width={tipW} height={tipH} rx="6" />
					<text className="fill-strong font-sans text-label font-medium" x="10" y="19">
						{tip.partial ? "Today, so far" : longDay.format(tip.date)}
					</text>
					{tipRows.map((row, r) => (
						<g key={row.key} transform={`translate(10 ${38 + r * 18})`}>
							{row.tone !== null && <circle className={FILL[row.tone]} cx="4" cy="-4" r="4" />}
							<text
								className={cx(
									"font-sans text-label",
									row.tone === null ? "fill-strong font-medium" : "fill-ink",
								)}
								x={row.tone === null ? 0 : 14}
							>
								{row.label}
							</text>
							<text
								className="fill-strong font-sans text-label tabular-nums"
								x={tipW - 20}
								textAnchor="end"
							>
								{fmt.format(row.value)}
							</text>
						</g>
					))}
					{tip.yours > 0 && (
						<text
							className="fill-stage-landed font-sans text-label font-medium"
							x="10"
							y={38 + tipRows.length * 18}
						>
							{tip.yours} of them yours
							{tip.yourSeries !== null && series.length > 1
								? `, in ${series[tip.yourSeries]?.label ?? "Other"}`
								: ""}
						</text>
					)}
				</g>
			)}
		</svg>
	);
}

/** The chart's series, each a swatch of its colour and its name. */
export function TrendLegend({ series }: { series: readonly TrendSeries[] }) {
	return (
		<ul className="m-0 flex list-none flex-wrap items-center gap-x-4 gap-y-1 p-0 text-label text-muted">
			{series.map((s) => (
				<li key={s.key} className="inline-flex items-center gap-1.5">
					<i className={cx("inline-block size-2 rounded-full", SWATCH[s.tone])} />
					<span className={s.key.startsWith("$") ? "font-mono" : undefined}>{s.label}</span>
				</li>
			))}
		</ul>
	);
}
