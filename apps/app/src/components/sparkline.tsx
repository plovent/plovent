/**
 * Counts over a window as small bars, as an issue list shows each issue's
 * volume: each bar its bin's share of the busiest, an empty bin a hairline.
 * Its colour is the charts' own (--chart-1), brought in here: a page with a
 * sparkline and no chart would otherwise draw its bars black.
 */

import "virtual:kumo-chart.css";
export function Sparkline({ counts, label }: { counts: readonly number[]; label: string }) {
	const most = Math.max(1, ...counts);
	const width = 96;
	const height = 24;
	const step = width / Math.max(1, counts.length);
	const bar = Math.max(1, step - 1);
	return (
		<span className="inline-flex shrink-0">
			<span className="sr-only">{label}</span>
			<svg
				viewBox={`0 0 ${width} ${height}`}
				className="h-6 w-24"
				aria-hidden
				preserveAspectRatio="none"
			>
				{counts.map((count, index) => {
					const h = count === 0 ? 1 : Math.max(2, (count / most) * height);
					return (
						<rect
							// Bins are positional: the index is the bin.
							// oxlint-disable-next-line react/no-array-index-key
							key={index}
							x={index * step}
							y={height - h}
							width={bar}
							height={h}
							className={count === 0 ? "fill-kumo-line" : "fill-chart-1"}
						/>
					);
				})}
			</svg>
		</span>
	);
}
