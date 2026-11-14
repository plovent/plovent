/**
 * A page and a heatmap's points over it, drawn at the page's own size and
 * scaled as one to the column (never up), so the points stay where they
 * were on it: the page either a frame (a recording's still, served by the
 * auth Worker) or, where there is none, a plain one of the size given. Each
 * point is a dot as strong as the caller says, 0 to 1, on a scale the
 * caller shares between pages so they compare. The experiment page's variant
 * views lay a variant's heatmap over its own page with it.
 */

import { type CSSProperties, type ReactNode, type Ref, useEffect, useRef, useState } from "react";

/** A place on the page, in its own pixels, and how strong, 0 to 1. */
export interface HeatPoint {
	x: number;
	y: number;
	strength: number;
}

/** A dot's radius, in the page's own pixels. */
const RADIUS = 14;

/** The measured width of an element, kept as it changes; null before it is laid out. */
function useWidth() {
	const box = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState<number | null>(null);
	useEffect(() => {
		const element = box.current;
		if (!element) return;
		const measure = () => setWidth(element.clientWidth || null);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	return { box, width };
}

export function PageHeatmap({
	width,
	height,
	frame,
	frameRef,
	points,
	label,
}: {
	/** The page's size, in its own pixels. */
	width: number;
	height: number;
	/** The page, framed; a plain page where there is none. */
	frame?: { src: string; title: string };
	/** The frame, for whoever hears what its page says. */
	frameRef?: Ref<HTMLIFrameElement>;
	points: readonly HeatPoint[];
	/** What the points are, for a screen reader. */
	label: string;
}) {
	const { box, width: room } = useWidth();
	const scale = room ? Math.min(1, room / width) : 1;
	return (
		// A page is drawn left to right, as it was recorded.
		<div
			ref={box}
			dir="ltr"
			className="relative h-(--fitted) w-full overflow-hidden rounded-corner border border-kumo-line"
			style={{ "--fitted": `${height * scale}px` } as CSSProperties}
		>
			<div
				className="relative h-(--page-h) w-(--page-w) origin-top-left scale-(--fit)"
				style={
					{ "--page-w": `${width}px`, "--page-h": `${height}px`, "--fit": scale } as CSSProperties
				}
			>
				{frame ? (
					// The still is this origin's own page, which runs its own script and fetches as this
					// origin; the recorded page inside it is sandboxed there with no scripts.
					// oxlint-disable-next-line react/iframe-missing-sandbox
					<iframe
						ref={frameRef}
						src={frame.src}
						title={frame.title}
						width={width}
						height={height}
						tabIndex={-1}
						loading="lazy"
						referrerPolicy="no-referrer"
						className="pointer-events-none block border-0 bg-kumo-base"
					/>
				) : (
					<div className="size-full bg-kumo-recessed" />
				)}
				<svg
					className="pointer-events-none absolute inset-0"
					width={width}
					height={height}
					viewBox={`0 0 ${width} ${height}`}
					data-points=""
				>
					<title>{label}</title>
					{points.map((point, index) => (
						<circle
							// oxlint-disable-next-line react/no-array-index-key -- places have no id, and are drawn whole each time
							key={index}
							cx={point.x}
							cy={point.y}
							r={RADIUS}
							className="fill-kumo-danger"
							fillOpacity={0.12 + 0.68 * point.strength}
						/>
					))}
				</svg>
			</div>
		</div>
	);
}

/** Pages side by side, scrolled together in place where they're taller than the screen. */
export function HeatmapScroll({ children }: { children: ReactNode }) {
	return <div className="max-h-screen overflow-y-auto">{children}</div>;
}
