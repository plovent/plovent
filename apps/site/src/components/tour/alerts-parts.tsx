/**
 * The alerts stop's pieces: an hourly chart with a threshold you drag and the
 * deploys marked on it, and the webhook's delivery of a firing. The stop's
 * state is the panel's (features/landing/tour/panels/alerts.tsx); these draw it.
 */

import {
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";

import { cx } from "@plovent/ui";

/** The stop's cards: one column, or the chart beside the delivery from a laptop's width. */
export function AlertsGrid({ children }: { children: ReactNode }) {
	return <div className="grid min-w-0 grid-cols-1 gap-3 p-3 sm:p-4 lg:grid-cols-5">{children}</div>;
}

/** A cell of the grid: the wide side, or the narrow one. */
export function AlertsCell({ wide, children }: { wide?: boolean; children: ReactNode }) {
	return (
		<div className={cx("flex min-w-0 flex-col gap-3", wide ? "lg:col-span-3" : "lg:col-span-2")}>
			{children}
		</div>
	);
}

export interface Point {
	/** Counts up from the first hour, so a point keeps its key as the chart moves. */
	id: number;
	value: number;
	/** Its hour, "14:00". */
	label: string;
}

export interface Deploy {
	/** The first point after it. */
	after: number;
	release: string;
}

const TOP = 70;
const TICKS = [0, 20, 40, 60];

/** The width the chart is drawn at, so its text stays at its type size. */
const useWidth = () => {
	const ref = useRef<SVGSVGElement>(null);
	const [width, setWidth] = useState(640);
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

/**
 * Sign-ups per hour: the line, the points under the threshold in the alert's
 * colour, each deploy as a marked line, and the threshold as a line to drag
 * (or to move with the arrow keys). Each new hour slides in from the right.
 */
export function AlertChart({
	points: all,
	deploys: marked,
	threshold,
	onThreshold,
	onThresholdSet,
}: {
	points: readonly Point[];
	deploys: readonly Deploy[];
	threshold: number;
	onThreshold: (value: number) => void;
	/** When a drag or a key press has finished moving it. */
	onThresholdSet: (value: number) => void;
}) {
	const [ref, W] = useWidth();
	const narrow = W < 480;
	const H = narrow ? 200 : 240;
	// The right margin holds the threshold's handle, so it never covers the line.
	const pad = { l: 30, r: narrow ? 66 : 92, t: 50, b: 24 };
	// A phone shows the last twelve hours, so an hour stays wide enough to tell deploys apart.
	const points = narrow ? all.slice(-12) : all;
	const first = points[0]?.id ?? 0;
	const deploys = marked.filter((deploy) => deploy.after > first);
	const plotW = W - pad.l - pad.r;
	const step = plotW / Math.max(1, points.length - 1);
	const x = (id: number) => pad.l + (id - first) * step;
	const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - Math.min(v, TOP) / TOP);
	const line = points.map(
		(p, i) => `${i ? "L" : "M"}${x(p.id).toFixed(1)},${y(p.value).toFixed(1)}`,
	);
	const area = `${line.join("")}L${x(points.at(-1)?.id ?? 0)},${y(0)}L${x(first)},${y(0)}Z`;

	// Each deploy's label takes the highest of three rows it fits in beside those before it,
	// and near the right edge reads leftwards.
	const rowEnds: number[] = [];
	const marks = deploys.map((deploy) => {
		const dx = x(deploy.after - 0.5);
		const text = narrow ? deploy.release : `Deploy ${deploy.release}`;
		const width = text.length * 7.2;
		const end = dx + 5 + width > W - pad.r;
		const from = end ? dx - 5 - width : dx + 5;
		let row = rowEnds.findIndex((taken) => taken < from - 6);
		if (row === -1) row = rowEnds.length < 3 ? rowEnds.length : 0;
		rowEnds[row] = end ? dx - 5 : dx + 5 + width;
		return { deploy, dx, text, end, y: 12 + row * 13 };
	});

	// Each new hour slides the series left by a step, eased, rather than jumping.
	const series = useRef<SVGGElement>(null);
	const last = points.at(-1)?.id;
	const seen = useRef(last);
	useLayoutEffect(() => {
		if (seen.current === last) return;
		seen.current = last;
		if (!series.current || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		series.current.animate(
			[{ transform: `translateX(${step}px)` }, { transform: "translateX(0)" }],
			{ duration: 420, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
		);
	}, [last, step]);

	const dragging = useRef(false);
	const valueAt = (clientY: number) => {
		const box = ref.current?.getBoundingClientRect();
		if (!box) return threshold;
		const v = ((pad.t + (H - pad.t - pad.b) - (clientY - box.top)) / (H - pad.t - pad.b)) * TOP;
		return Math.round(Math.min(TOP - 5, Math.max(5, v)));
	};
	const onDown = (event: PointerEvent<SVGElement>) => {
		dragging.current = true;
		event.currentTarget.setPointerCapture(event.pointerId);
		onThreshold(valueAt(event.clientY));
	};
	const onMove = (event: PointerEvent<SVGElement>) => {
		if (dragging.current) onThreshold(valueAt(event.clientY));
	};
	const onUp = (event: PointerEvent<SVGElement>) => {
		if (!dragging.current) return;
		dragging.current = false;
		onThresholdSet(valueAt(event.clientY));
	};
	const onKey = (event: KeyboardEvent<SVGElement>) => {
		const by = event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : 0;
		if (!by) return;
		event.preventDefault();
		const next = Math.min(TOP - 5, Math.max(5, threshold + by * (event.shiftKey ? 5 : 1)));
		onThreshold(next);
		onThresholdSet(next);
	};

	const [focused, setFocused] = useState(false);
	const ty = y(threshold);
	return (
		<svg
			ref={ref}
			className="block w-full touch-none select-none overflow-visible"
			viewBox={`0 0 ${W} ${H}`}
			height={H}
		>
			<title>Sign-ups per hour over the last day, with the alert's threshold</title>
			<defs>
				<clipPath id="alerts-plot">
					<rect x={pad.l - 16} y={0} width={plotW + 36} height={H} />
				</clipPath>
			</defs>
			{TICKS.map((v) => (
				<g key={v}>
					<line className="chart-grid" x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} />
					<text className="chart-axis" x={pad.l - 8} y={y(v) + 4} textAnchor="end">
						{v}
					</text>
				</g>
			))}
			<g clipPath="url(#alerts-plot)">
				<g ref={series}>
					<path className="fill-series-1 opacity-10" d={area} />
					<path
						className="stroke-series-1"
						d={line.join("")}
						fill="none"
						strokeWidth={2}
						strokeLinejoin="round"
					/>
					{points.map((p) => (
						<circle
							key={p.id}
							className={cx(
								"transition-colors duration-200 ease-gentle",
								p.value < threshold ? "fill-bad" : "fill-series-1",
							)}
							cx={x(p.id)}
							cy={y(p.value)}
							r={p.value < threshold ? 3.5 : 2.5}
						/>
					))}
					{marks.map(({ deploy, dx, text, end, y: ly }) => (
						<g key={deploy.after}>
							<line
								className="stroke-agent-change"
								x1={dx}
								x2={dx}
								y1={ly - 9}
								y2={y(0)}
								strokeDasharray="4 3"
								strokeWidth={1.5}
							/>
							<text
								className="chart-axis fill-agent-change"
								x={end ? dx - 5 : dx + 5}
								y={ly}
								textAnchor={end ? "end" : "start"}
							>
								{text}
							</text>
						</g>
					))}
					{points.map(
						(p, i) =>
							i % (narrow ? 4 : 6) === 2 && (
								<text key={p.id} className="chart-axis" x={x(p.id)} y={H - 6} textAnchor="middle">
									{p.label}
								</text>
							),
					)}
				</g>
			</g>
			<g
				className="cursor-ns-resize outline-none"
				// oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a line drawn on the chart and dragged there: an <input> can't be one
				role="slider"
				tabIndex={0}
				aria-label="Alert threshold, sign-ups an hour"
				aria-orientation="vertical"
				aria-valuemin={5}
				aria-valuemax={TOP - 5}
				aria-valuenow={threshold}
				onPointerDown={onDown}
				onPointerMove={onMove}
				onPointerUp={onUp}
				onPointerCancel={onUp}
				onKeyDown={onKey}
				onFocus={(event) => setFocused(event.currentTarget.matches(":focus-visible"))}
				onBlur={() => setFocused(false)}
			>
				<rect x={pad.l} y={ty - 12} width={W - pad.l} height={24} fill="transparent" />
				<line
					className="stroke-bad"
					x1={pad.l}
					x2={W - pad.r}
					y1={ty}
					y2={ty}
					strokeWidth={focused ? 3 : 1.5}
					strokeDasharray="6 4"
				/>
				<rect
					className="fill-bad"
					x={W - pad.r + 4}
					y={ty - 11}
					width={pad.r - 4}
					height={22}
					rx={6}
				/>
				<text
					className="fill-white font-sans text-label font-medium"
					x={W - pad.r / 2 + 2}
					y={ty + 4}
					textAnchor="middle"
				>
					{narrow ? `Below ${threshold}` : `⇕ Below ${threshold}`}
				</text>
			</g>
		</svg>
	);
}

/** A button on the stop's own scale. */
export function AlertsAction({
	onClick,
	disabled,
	children,
}: {
	onClick: () => void;
	disabled?: boolean;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			disabled={disabled}
			data-plovent-no-autocapture
			onClick={onClick}
			className="press inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-corner border border-line-strong px-3 py-1.5 text-small font-medium text-ink hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50"
		>
			{children}
		</button>
	);
}

/** The JSON a delivery sent, as sent: indented, in the code face, scrolling within itself. */
export function Payload({ json }: { json: string }) {
	return (
		<pre
			className="m-0 max-h-72 overflow-auto rounded-corner border border-line bg-raised p-3 font-mono text-micro leading-body whitespace-pre-wrap break-words text-ink"
			// oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region must take focus to be scrolled by keyboard
			tabIndex={0}
		>
			<code>{json}</code>
		</pre>
	);
}

/** A delivery's request line: the method, the endpoint, its answer and how long it took. */
export function RequestLine({
	endpoint,
	status,
	ms,
	at,
}: {
	endpoint: string;
	status: number;
	ms: number;
	at: string;
}) {
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono text-label">
			<b className="font-semibold text-strong">POST</b>
			<span className="min-w-0 truncate text-ink">{endpoint}</span>
			<span className="ms-auto inline-flex items-center gap-2 text-muted">
				<span className="rounded-corner bg-good-tint px-1.5 py-0.5 font-medium text-good">
					{status} OK
				</span>
				<span className="tabular-nums">{ms} ms</span>
				<span className="tabular-nums">{at}</span>
			</span>
		</div>
	);
}

/** Where nothing has been sent yet: what will be, and when. */
export function Waiting({ children }: { children: ReactNode }) {
	return (
		<div className="grid min-h-40 place-items-center rounded-corner border border-dashed border-line p-4 text-center text-small text-muted text-pretty">
			{children}
		</div>
	);
}
