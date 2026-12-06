/**
 * The replay panel's player: the visitor's last minute on this page, played
 * over a wireframe of it. The window scrolls as theirs did, the pointer moves
 * with a short trail, and each click ripples. A scrubber with their events
 * marked on it, play and pause, a speed, and skipping the still stretches.
 *
 * Each frame is drawn straight into the SVG, not through React: a few hundred
 * boxes re-rendered sixty times a second would be the page's whole budget.
 */

import {
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useRef,
	useState,
} from "react";

import { cx } from "@plovent/ui";
import type { Recording, Sample } from "./replay-recorder.ts";
import type { Block, Wireframe } from "./replay-wireframe.ts";

export interface ReplayMarker {
	readonly id: number;
	readonly t: number;
	readonly label: string;
}

type Point = { readonly t: number; readonly x: number; readonly y: number };

const SVG = "http://www.w3.org/2000/svg";
const TRAIL_MS = 650;
const STILL_MS = 2000;

export const clock = (ms: number) => {
	const s = Math.max(0, Math.floor(ms / 1000));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** The last sample at or before `t`, by binary search over samples in time order. */
const lastAt = <T extends { t: number }>(list: readonly T[], t: number): T | undefined => {
	let lo = 0;
	let hi = list.length - 1;
	let found: T | undefined;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const item = list[mid] as T;
		if (item.t <= t) {
			found = item;
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return found;
};

const reduced = () =>
	typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The recording split by kind, each in time order. */
const tracks = (recording: Recording) => {
	const points: Point[] = [];
	const clicks: Point[] = [];
	const scrolls: Array<{ t: number; y: number }> = [];
	const sizes: Array<{ t: number; w: number; h: number }> = [];
	for (const s of recording.samples as readonly Sample[]) {
		if (s.k === "move" || s.k === "click") points.push(s);
		if (s.k === "click") clicks.push(s);
		if (s.k === "scroll") scrolls.push(s);
		if (s.k === "size") sizes.push(s);
	}
	const times = recording.samples.map((s) => s.t);
	return { points, clicks, scrolls, sizes, times };
};

const BLOCK_CLASS: Record<Block["kind"], string> = {
	section: "stroke-line",
	heading: "fill-muted opacity-50",
	text: "fill-line-strong opacity-80",
	control: "fill-raised stroke-line-strong",
	media: "fill-raised stroke-line",
};

/** One box of the wireframe: text as its lines, everything else as itself. */
function WireBlock({ block }: { block: Block }) {
	const lines = block.kind === "text" ? (block.lines ?? 0) : 0;
	if (lines) {
		const step = block.h / lines;
		return (
			<>
				{Array.from({ length: Math.min(lines, 40) }, (_, i) => (
					<rect
						// oxlint-disable-next-line react/no-array-index-key -- a paragraph's lines are its order
						key={i}
						className={BLOCK_CLASS.text}
						x={block.x}
						y={block.y + i * step + step * 0.25}
						width={i === lines - 1 && lines > 1 ? block.w * 0.6 : block.w}
						height={step * 0.5}
						rx={step * 0.2}
					/>
				))}
			</>
		);
	}
	const heading = block.kind === "heading";
	return (
		<rect
			className={BLOCK_CLASS[block.kind]}
			fill={block.kind === "section" ? "none" : undefined}
			x={block.x}
			y={heading ? block.y + block.h * 0.15 : block.y}
			width={block.w}
			height={heading ? block.h * 0.7 : block.h}
			rx={block.kind === "control" ? 6 : 4}
			strokeWidth={2}
		/>
	);
}

/** The wireframe and the pointer: the stage. Drawn once; `draw` moves it. */
function Stage({
	wire,
	size,
	maxHeight,
	svgRef,
	fixedRef,
	trailRef,
	cursorRef,
	ripplesRef,
}: {
	wire: Wireframe;
	size: { w: number; h: number };
	maxHeight: number;
	svgRef: RefObject<SVGSVGElement | null>;
	fixedRef: RefObject<SVGGElement | null>;
	trailRef: RefObject<SVGPathElement | null>;
	cursorRef: RefObject<SVGGElement | null>;
	ripplesRef: RefObject<SVGGElement | null>;
}) {
	const holder = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(600);
	useEffect(() => {
		if (!holder.current) return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setWidth(Math.round(entry.contentRect.width));
		});
		observer.observe(holder.current);
		return () => observer.disconnect();
	}, []);
	const height = Math.min(maxHeight, Math.round((width * size.h) / Math.max(1, size.w)));
	return (
		<div
			ref={holder}
			className="overflow-hidden rounded-corner border border-line bg-raised"
			aria-hidden="true"
		>
			<svg
				className="block w-full"
				height={height}
				viewBox={`0 0 ${size.w} ${size.h}`}
				preserveAspectRatio="xMidYMin meet"
			>
				{/* The visitor's window: what lies outside it, sideways overflow included, is clipped. */}
				<svg
					ref={svgRef}
					x="0"
					y="0"
					width={size.w}
					height={size.h}
					viewBox={`0 0 ${size.w} ${size.h}`}
				>
					<rect className="fill-page" x="0" y="0" width={wire.width} height={wire.height} />
					{wire.blocks.map((block, i) => (
						// oxlint-disable-next-line react/no-array-index-key -- the wireframe is drawn once, in page order
						<WireBlock key={i} block={block} />
					))}
					<g ref={fixedRef}>
						{wire.fixed.length > 0 && (
							<rect
								className="fill-page stroke-line"
								x="0"
								y="0"
								width={wire.width}
								height={Math.max(...wire.fixed.map((b) => b.y + b.h)) + 8}
							/>
						)}
						{wire.fixed.map((block, i) => (
							// oxlint-disable-next-line react/no-array-index-key -- drawn once, in page order
							<WireBlock key={i} block={block} />
						))}
					</g>
					<path
						ref={trailRef}
						className="stroke-accent opacity-50"
						fill="none"
						strokeLinecap="round"
						strokeLinejoin="round"
					/>
					<g ref={ripplesRef} />
					<g ref={cursorRef} visibility="hidden">
						<path
							className="fill-strong stroke-page"
							strokeWidth="1.5"
							strokeLinejoin="round"
							d="M0 0 L0 15.5 L4.2 11.6 L7 18 L9.6 16.9 L6.9 10.6 L12.4 10.6 Z"
						/>
					</g>
				</svg>
			</svg>
		</div>
	);
}

/** The scrubber: the recording's length, the visitor's events on it, and where play is. */
function Scrubber({
	duration,
	markers,
	clicks,
	from,
	time,
	onSeek,
	onToggle,
	headRef,
	fillRef,
}: {
	duration: number;
	markers: readonly ReplayMarker[];
	clicks: readonly number[];
	from: number;
	time: number;
	onSeek: (offset: number) => void;
	onToggle: () => void;
	headRef: RefObject<SVGGElement | null>;
	fillRef: RefObject<SVGRectElement | null>;
}) {
	const ref = useRef<SVGSVGElement>(null);
	const [W, setW] = useState(600);
	useEffect(() => {
		if (!ref.current) return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setW(Math.max(200, Math.round(entry.contentRect.width)));
		});
		observer.observe(ref.current);
		return () => observer.disconnect();
	}, []);
	const H = 36;
	const pad = 8;
	const x = (offset: number) => pad + ((W - pad * 2) * offset) / Math.max(1, duration);
	const seekFrom = (event: PointerEvent<SVGSVGElement>) => {
		const box = event.currentTarget.getBoundingClientRect();
		const ratio =
			(event.clientX - box.left - (pad * box.width) / W) / (box.width - (2 * pad * box.width) / W);
		onSeek(Math.min(1, Math.max(0, ratio)) * duration);
	};
	const onKey = (event: KeyboardEvent<SVGSVGElement>) => {
		const step = event.shiftKey ? 5000 : 1000;
		const next =
			event.key === "ArrowRight" || event.key === "ArrowUp"
				? time + step
				: event.key === "ArrowLeft" || event.key === "ArrowDown"
					? time - step
					: event.key === "Home"
						? 0
						: event.key === "End"
							? duration
							: null;
		if (event.key === " " || event.key === "k") {
			event.preventDefault();
			onToggle();
			return;
		}
		if (next === null) return;
		event.preventDefault();
		onSeek(Math.min(duration, Math.max(0, next)));
	};
	return (
		<svg
			ref={ref}
			className="block w-full cursor-pointer touch-none rounded-corner outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent"
			viewBox={`0 0 ${W} ${H}`}
			height={H}
			// oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a range input can't draw the events on its track; this is the slider pattern, keys and all
			role="slider"
			tabIndex={0}
			aria-label="Position in the replay"
			aria-valuemin={0}
			aria-valuemax={Math.round(duration / 1000)}
			aria-valuenow={Math.round(time / 1000)}
			aria-valuetext={`${clock(time)} of ${clock(duration)}`}
			onKeyDown={onKey}
			onPointerDown={(event) => {
				event.currentTarget.setPointerCapture(event.pointerId);
				seekFrom(event);
			}}
			onPointerMove={(event) => {
				if (event.currentTarget.hasPointerCapture(event.pointerId)) seekFrom(event);
			}}
		>
			<rect className="fill-line" x={pad} y={22} width={W - pad * 2} height={4} rx={2} />
			<rect ref={fillRef} className="fill-accent" x={pad} y={22} width={0} height={4} rx={2} />
			{clicks.map((t) => (
				<rect
					key={`c${t}`}
					className="fill-strong opacity-40"
					x={x(t - from) - 0.5}
					y={19}
					width={1}
					height={10}
				/>
			))}
			{markers.map((m) => (
				<circle
					key={m.id}
					className="fill-stage-landed stroke-page"
					strokeWidth={1.5}
					cx={x(m.t - from)}
					cy={9}
					r={3.5}
				>
					<title>{`${m.label} at ${clock(m.t - from)}`}</title>
				</circle>
			))}
			<g ref={headRef}>
				<circle className="fill-page stroke-accent" strokeWidth={2} cx={0} cy={24} r={6} />
			</g>
		</svg>
	);
}

const SPEEDS = [1, 2, 4] as const;

export function ReplayPlayer({
	recording,
	wire,
	markers,
	seek,
	autoplay,
	controls,
	onPlay,
	onTime,
}: {
	recording: Recording;
	wire: Wireframe;
	markers: readonly ReplayMarker[];
	/** A position to jump to, from outside: the events list. A new object each time. */
	seek: { readonly t: number } | null;
	autoplay: boolean;
	/** More controls, after the player's own. */
	controls?: ReactNode;
	onPlay: (speed: number) => void;
	onTime: (offset: number) => void;
}) {
	const svgRef = useRef<SVGSVGElement>(null);
	const fixedRef = useRef<SVGGElement>(null);
	const trailRef = useRef<SVGPathElement>(null);
	const cursorRef = useRef<SVGGElement>(null);
	const ripplesRef = useRef<SVGGElement>(null);
	const headRef = useRef<SVGGElement>(null);
	const fillRef = useRef<SVGRectElement>(null);
	const [playing, setPlaying] = useState(false);
	const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(2);
	const [skip, setSkip] = useState(true);
	const [time, setTime] = useState(0);
	const now = useRef(0);
	const drawn = useRef(0);
	const [data] = useState(() => tracks(recording));
	const duration = Math.max(1000, recording.to - recording.from);
	const size = recording.size.w ? recording.size : { w: wire.width, h: 800 };

	const ripple = (x: number, y: number, k: number) => {
		const holder = ripplesRef.current;
		if (!holder) return;
		const circle = document.createElementNS(SVG, "circle");
		circle.setAttribute("cx", String(x));
		circle.setAttribute("cy", String(y));
		circle.setAttribute("r", String(14 * k));
		circle.setAttribute("class", "stroke-accent");
		circle.setAttribute("fill", "none");
		circle.setAttribute("stroke-width", String(2.5 * k));
		circle.style.transformBox = "fill-box";
		circle.style.transformOrigin = "center";
		holder.append(circle);
		const motion = reduced()
			? [{ opacity: 0.9 }, { opacity: 0 }]
			: [
					{ opacity: 0.9, transform: "scale(0.35)" },
					{ opacity: 0, transform: "scale(1.5)" },
				];
		const animation = circle.animate(motion, {
			duration: 560,
			easing: "cubic-bezier(0.16, 1, 0.3, 1)",
			fill: "forwards",
		});
		animation.onfinish = () => circle.remove();
	};

	/** Puts the stage where it was at `offset` ms into the recording. */
	const draw = (offset: number, playingForward: boolean) => {
		const t = recording.from + offset;
		const at = lastAt(data.sizes, t) ?? size;
		const scroll = lastAt(data.scrolls, t)?.y ?? recording.scroll;
		const svg = svgRef.current;
		if (svg) svg.setAttribute("viewBox", `0 ${scroll} ${at.w} ${at.h}`);
		fixedRef.current?.setAttribute("transform", `translate(0 ${scroll})`);
		// The pointer is drawn at a size that reads at the stage's scale.
		const outer = svg?.ownerSVGElement;
		const scale = outer
			? Math.min(outer.clientWidth / size.w, outer.clientHeight / size.h) || 1
			: 1;
		const k = Math.max(1, 0.9 / scale);
		const point = lastAt(data.points, t);
		const cursor = cursorRef.current;
		if (cursor) {
			if (point && t - point.t < 20_000) {
				cursor.setAttribute("visibility", "visible");
				cursor.setAttribute("transform", `translate(${point.x} ${point.y + scroll}) scale(${k})`);
			} else cursor.setAttribute("visibility", "hidden");
		}
		const trail = trailRef.current;
		if (trail) {
			const recent = data.points.filter((p) => p.t > t - TRAIL_MS && p.t <= t);
			trail.setAttribute(
				"d",
				recent.length > 1
					? recent.map((p, i) => `${i ? "L" : "M"}${p.x} ${p.y + scroll}`).join(" ")
					: "",
			);
			trail.setAttribute("stroke-width", String(3 * k));
		}
		const previous = recording.from + drawn.current;
		if (playingForward && t > previous && t - previous < 1500) {
			for (const click of data.clicks) {
				if (click.t > previous && click.t <= t) ripple(click.x, click.y + scroll, k);
			}
		}
		drawn.current = offset;
		const head = headRef.current;
		const fill = fillRef.current;
		const track = fill?.ownerSVGElement?.viewBox.baseVal.width ?? 0;
		if (head && fill && track) {
			const x = 8 + ((track - 16) * offset) / duration;
			head.setAttribute("transform", `translate(${x} 0)`);
			fill.setAttribute("width", String(Math.max(0, x - 8)));
		}
	};

	const seekTo = (offset: number) => {
		now.current = offset;
		ripplesRef.current?.replaceChildren();
		draw(offset, false);
		setTime(offset);
		onTime(offset);
	};

	// The first frame, and autoplay where motion is welcome.
	useEffect(() => {
		draw(0, false);
		// oxlint-disable-next-line react/set-state-in-effect -- whether motion is welcome is known only in the browser
		if (autoplay && !reduced()) setPlaying(true);
		// oxlint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-effect-dependencies -- once, for the recording this player was made with
	}, []);

	useEffect(() => {
		// oxlint-disable-next-line react/set-state-in-effect -- a seek from outside moves the player, which keeps its own time
		if (seek) seekTo(Math.min(duration, Math.max(0, seek.t - recording.from)));
		// oxlint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-effect-dependencies -- a new seek object is the signal
	}, [seek]);

	useEffect(() => {
		if (!playing) return;
		if (now.current >= duration - 50) seekTo(0);
		let frame = 0;
		let last = performance.now();
		let shown = 0;
		const tick = (stamp: number) => {
			let offset = now.current + (stamp - last) * speed;
			last = stamp;
			if (skip) {
				// Past a still stretch, jump to just before the next thing that happens.
				const t = recording.from + offset;
				const next = data.times.find((x) => x > t);
				const nextMarker = markers.find((m) => m.t > t)?.t;
				const upcoming = Math.min(next ?? Infinity, nextMarker ?? Infinity);
				if (upcoming !== Infinity && upcoming - t > STILL_MS)
					offset = upcoming - recording.from - 300;
			}
			if (offset >= duration) {
				now.current = duration;
				draw(duration, true);
				setTime(duration);
				onTime(duration);
				setPlaying(false);
				return;
			}
			now.current = offset;
			draw(offset, true);
			if (stamp - shown > 120) {
				shown = stamp;
				setTime(offset);
				onTime(offset);
			}
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
		// oxlint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-effect-dependencies -- the loop restarts on what it reads
	}, [playing, speed, skip]);

	const toggle = () => {
		if (!playing) onPlay(speed);
		setPlaying((on) => !on);
	};

	return (
		<div className="grid gap-3">
			<Stage
				wire={wire}
				size={size}
				maxHeight={size.h > size.w ? 360 : 400}
				svgRef={svgRef}
				fixedRef={fixedRef}
				trailRef={trailRef}
				cursorRef={cursorRef}
				ripplesRef={ripplesRef}
			/>
			<Scrubber
				duration={duration}
				markers={markers}
				clicks={data.clicks.map((c) => c.t)}
				from={recording.from}
				time={time}
				onSeek={seekTo}
				onToggle={toggle}
				headRef={headRef}
				fillRef={fillRef}
			/>
			<div className="flex flex-wrap items-center gap-2">
				<button
					type="button"
					onClick={toggle}
					data-plovent-no-autocapture
					className="press inline-flex min-w-20 cursor-pointer items-center justify-center gap-1.5 rounded-corner bg-action px-3 py-1.5 text-small font-medium text-action-ink hover:bg-action-hover hover:text-action-hover-ink"
				>
					<svg viewBox="0 0 12 12" className="size-3 fill-current" aria-hidden="true">
						{playing ? (
							<path d="M2 1h3v10H2zM7 1h3v10H7z" />
						) : (
							<path d="M2.5 1.2v9.6a.5.5 0 0 0 .76.43l7.7-4.8a.5.5 0 0 0 0-.86l-7.7-4.8a.5.5 0 0 0-.76.43z" />
						)}
					</svg>
					{playing ? "Pause" : "Play"}
				</button>
				<span className="font-mono text-label tabular-nums text-muted">
					{clock(time)} / {clock(duration)}
				</span>
				<fieldset className="m-0 ms-auto inline-flex rounded-corner border border-line p-0.5 text-label">
					<legend className="sr-only">Speed</legend>
					{SPEEDS.map((s) => (
						<button
							key={s}
							type="button"
							aria-pressed={s === speed}
							data-plovent-no-autocapture
							onClick={() => setSpeed(s)}
							className="press cursor-pointer rounded-corner px-2 py-1 text-muted tabular-nums hover:text-ink aria-pressed:bg-raised aria-pressed:text-strong"
						>
							{s}×
						</button>
					))}
				</fieldset>
				<button
					type="button"
					aria-pressed={skip}
					data-plovent-no-autocapture
					onClick={() => setSkip((on) => !on)}
					className={cx(
						"press inline-flex cursor-pointer items-center gap-1.5 rounded-corner border border-line px-2 py-1 text-label hover:text-ink",
						skip ? "text-strong" : "text-muted",
					)}
				>
					<span
						className={cx(
							"inline-block size-2.5 rounded-full border",
							skip ? "border-accent bg-accent" : "border-line-strong",
						)}
						aria-hidden="true"
					/>
					Skip inactivity
				</button>
				{controls}
			</div>
		</div>
	);
}

/** What happened, in order: the visitor's events in the recording, each a jump to its moment. */
export function ReplayEvents({
	markers,
	from,
	time,
	onSeek,
}: {
	markers: readonly ReplayMarker[];
	from: number;
	time: number;
	onSeek: (t: number) => void;
}) {
	if (!markers.length) {
		return (
			<p className="m-0 text-small text-muted">
				Your events in this minute show here: scroll, click a tab, copy something.
			</p>
		);
	}
	let current = -1;
	markers.forEach((m, i) => {
		if (m.t - from <= time) current = i;
	});
	return (
		<ol className="m-0 grid max-h-80 list-none gap-0.5 overflow-y-auto p-0">
			{markers.map((m, i) => (
				<li key={m.id}>
					<button
						type="button"
						data-plovent-no-autocapture
						aria-current={i === current || undefined}
						onClick={() => onSeek(m.t)}
						className={cx(
							"press flex w-full min-w-0 cursor-pointer items-baseline gap-3 rounded-corner px-2 py-1.5 text-start hover:bg-raised",
							i === current ? "bg-raised text-strong" : i > current ? "text-muted" : "text-ink",
						)}
					>
						<span className="font-mono text-label tabular-nums text-muted">
							{clock(m.t - from)}
						</span>
						<span className="truncate font-mono text-label">{m.label}</span>
					</button>
				</li>
			))}
		</ol>
	);
}
