import { type CSSProperties, type RefObject, useLayoutEffect, useRef, useState } from "react";

import type { Stage } from "../lib/stage.ts";
import { cx } from "../lib/cx.ts";
import { Droplet } from "./droplet.tsx";
import { GlassLayer } from "./glass-layer.tsx";
import { Morph } from "./morph.tsx";

/** An event as the page shows it: its name, a property or two, and how far it has got. */
export interface EventView {
	readonly event: string;
	readonly props: ReadonlyArray<readonly [string, string]>;
	readonly stage: Stage;
	/** The stage in words: "Recorded", "Sent · batch of 3", "Landed". */
	readonly status: string;
	/** On its way out: the bead runs down the pane, the toast sinks. */
	readonly leaving: boolean;
}

function EventProps({ props }: { props: EventView["props"] }) {
	return (
		<span className="flex flex-wrap gap-x-2 font-mono text-label leading-note">
			{props.map(([key, v]) => (
				<span key={key}>
					<span className="text-muted">{key}:</span> <span className="text-prop">{v}</span>
				</span>
			))}
		</span>
	);
}

/** The stage, in Kumo's status colours: warning amber, info blue, success green. */
const CHIP = {
	recorded: "bg-warn-tint text-warn",
	sent: "bg-info-tint text-info",
	landed: "bg-good-tint text-good",
} as const;

/** The longest the label gets: the space for the chip always fits it. */
const LONGEST = "Sent · batch of 88";
const PILL = "rounded-corner px-2 py-0.75 font-sans text-micro font-medium leading-label";

/**
 * The stage chip. The space it takes is fixed at its longest label's, so the
 * tip or toast around it never changes size: a glass card that resizes
 * rebuilds its rim from a new image, and the glow flickers while it does.
 * Inside that space the pill hugs its label, and eases its width to a new one.
 */
function StageChip({ view }: { view: EventView }) {
	const label = useRef<HTMLSpanElement>(null);
	const [width, setWidth] = useState<number | null>(null);
	const { status } = view;
	// Measured again whenever the label changes.
	useLayoutEffect(() => {
		if (label.current && status) setWidth(label.current.offsetWidth);
	}, [status]);
	return (
		<span className="inline-grid flex-none justify-items-end whitespace-nowrap *:col-start-1 *:row-start-1">
			<span className={cx(PILL, "invisible")} aria-hidden="true">
				{LONGEST}
			</span>
			<span
				className={cx(PILL, "chip-width overflow-hidden", CHIP[view.stage])}
				style={width === null ? undefined : ({ "--chip-w": `${width}px` } as CSSProperties)}
			>
				<span ref={label} className="inline-block">
					<Morph value={view.status} onGlass />
				</span>
			</span>
		</span>
	);
}

/** A tip's or toast's own size, untransformed, as it changes: the stack's front sets the others'. */
const useSize = (
	ref: RefObject<HTMLElement | null>,
	id: number | undefined,
	onSize?: (id: number, size: Size) => void,
) => {
	// Measured before the first paint, so the cards behind a new front take its size
	// in the same frame it arrives, rather than one frame later.
	useLayoutEffect(() => {
		const node = ref.current;
		if (!node || !onSize || id === undefined) return;
		const report = () => onSize(id, { w: node.offsetWidth, h: node.offsetHeight });
		report();
		const observer = new ResizeObserver(report);
		observer.observe(node);
		return () => observer.disconnect();
	}, [ref, id, onSize]);
};

/** A box's size in px. */
export interface Size {
	readonly w: number;
	readonly h: number;
}

/**
 * A bead on the glass beside the control or point an event came from, kept on
 * screen once its size is known. Tips from the same spot stack in depth, as
 * Sonner stacks toasts: `stack` 0 is the newest, in front by the point, and
 * each older one sits behind it, a little higher and smaller, the front's size.
 */
export function EventTip({
	view,
	at,
	stack = 0,
	buried = false,
	front,
	id,
	onSize,
}: {
	view: EventView;
	at: { x: number; y: number };
	stack?: number;
	/** Past the stack's visible few: still there, out of sight. */
	buried?: boolean;
	/** The size of the stack's front, which a tip behind it takes. */
	front?: Size;
	/** Which one it is, for `onSize`. */
	id?: number;
	/** Its own size, as it changes. */
	onSize?: (id: number, size: Size) => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	useSize(ref, id, onSize);
	const [fit, setFit] = useState<{ nudge: number; flip: boolean }>({ nudge: 0, flip: false });
	useLayoutEffect(() => {
		const r = ref.current?.getBoundingClientRect();
		if (!r) return;
		const nudge = Math.min(0, window.innerWidth - 12 - r.right) + Math.max(0, 12 - r.left);
		setFit({ nudge, flip: r.top < 8 });
	}, []);
	return (
		<div
			ref={ref}
			className="tip"
			data-leaving={view.leaving || undefined}
			data-flip={fit.flip || undefined}
			data-buried={buried || undefined}
			data-behind={stack > 0 || undefined}
			style={
				{
					"--x": `${at.x}px`,
					"--y": `${at.y}px`,
					"--nudge": `${fit.nudge}px`,
					"--stack": stack,
					// Behind the front, its size is the front's, so only its edge shows.
					"--front-w": front && stack > 0 ? `${front.w}px` : undefined,
					"--front-h": front && stack > 0 ? `${front.h}px` : undefined,
				} as CSSProperties
			}
		>
			<GlassLayer behind="#page" depth={8} dome={6} strength={14} blur={7} />
			<Droplet stage={view.stage} size="lg" />
			<span className="flex min-w-0 items-baseline gap-2.5">
				<span className="font-medium text-strong">{view.event}</span>
				<EventProps props={view.props} />
			</span>
			<StageChip view={view} />
		</div>
	);
}

/**
 * A toast in the corner, for an event with no origin on screen, stacked in
 * depth as Sonner stacks them: `index` 0 is the newest, in front, and each
 * older one sits behind it, a little higher and smaller, the front's height.
 */
export function EventToast({
	view,
	index,
	buried,
	front,
	id,
	onSize,
}: {
	view: EventView;
	index: number;
	/** Past the stack's visible few: still there, faded out. */
	buried: boolean;
	/** The size of the stack's front, which a toast behind it takes. */
	front?: Size;
	/** Which one it is, for `onSize`. */
	id?: number;
	/** Its own size, as it changes. */
	onSize?: (id: number, size: Size) => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	useSize(ref, id, onSize);
	return (
		<div
			ref={ref}
			className="toast"
			data-leaving={view.leaving || undefined}
			data-buried={buried || undefined}
			data-behind={index > 0 || undefined}
			style={
				{
					"--i": index,
					// Behind the front, its height is the front's, so only its edge shows.
					"--front-h": front && index > 0 ? `${front.h}px` : undefined,
				} as CSSProperties
			}
		>
			<GlassLayer behind="#page" depth={10} dome={6} strength={14} blur={7} />
			<Droplet stage={view.stage} size="lg" />
			<span className="grid min-w-0 gap-0.5">
				<span className="font-mono text-code font-medium leading-note text-strong">
					{view.event}
				</span>
				<EventProps props={view.props} />
			</span>
			<StageChip view={view} />
		</div>
	);
}
