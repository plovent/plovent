/**
 * Counts as wide bars across a card, oldest first, as a live alert's page
 * draws its last two hours (API.md §5.29): each bar its share of the
 * busiest, an empty one a hairline, and where given, a dashed line across
 * at the level they're judged against. Said to a screen reader as a
 * sentence the caller writes, the bars hidden from it.
 */

import "virtual:kumo-chart.css";

const WIDTH = 480;
const HEIGHT = 120;

export function LiveBars({
	values,
	line,
	label,
}: {
	values: readonly number[];
	/** A level across the bars, on their scale: what fires an alert, or what it expects. */
	line: number | null;
	label: string;
}) {
	const most = Math.max(1, ...values, line ?? 0);
	const step = WIDTH / Math.max(1, values.length);
	const bar = Math.max(1, step - (step > 3 ? 1 : 0));
	const y = (value: number) => HEIGHT - Math.max(1, (value / most) * HEIGHT);
	return (
		<div className="relative">
			<span className="sr-only">{label}</span>
			<svg
				viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
				className="h-32 w-full"
				preserveAspectRatio="none"
				aria-hidden
			>
				{values.map((value, index) => (
					<rect
						// Bars are positional: the index is the minute or the span.
						// oxlint-disable-next-line react/no-array-index-key
						key={index}
						x={index * step}
						y={y(value)}
						width={bar}
						height={HEIGHT - y(value)}
						className={value === 0 ? "fill-kumo-line" : "fill-chart-1"}
					/>
				))}
				{line !== null && (
					<line
						x1={0}
						x2={WIDTH}
						y1={y(line)}
						y2={y(line)}
						className="stroke-kumo-danger"
						strokeWidth={1.5}
						strokeDasharray="6 4"
						vectorEffect="non-scaling-stroke"
					/>
				)}
			</svg>
		</div>
	);
}
