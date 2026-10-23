import { type CSSProperties, useLayoutEffect, useRef, useState } from "react";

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

function StageChip({ view }: { view: EventView }) {
	return (
		<span
			className={cx(
				"inline-block flex-none whitespace-nowrap rounded-corner px-2 py-0.75 font-sans text-micro font-medium leading-label transition-colors duration-200 ease-gentle",
				CHIP[view.stage],
			)}
		>
			<Morph value={view.status} />
		</span>
	);
}

/**
 * A bead on the glass beside the control or point an event came from, kept on
 * screen once its size is known. Tips from the same spot stack: `stack` 0 is
 * the newest, by the point, and each older one sits a place above it.
 */
export function EventTip({
	view,
	at,
	stack = 0,
	buried = false,
}: {
	view: EventView;
	at: { x: number; y: number };
	stack?: number;
	/** Above the stack's visible few: still there, out of sight. */
	buried?: boolean;
}) {
	const ref = useRef<HTMLDivElement>(null);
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
			style={
				{
					"--x": `${at.x}px`,
					"--y": `${at.y}px`,
					"--nudge": `${fit.nudge}px`,
					"--stack": stack,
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

/** A toast in the corner, for an event with no origin on screen; `index` 0 is the newest. */
export function EventToast({
	view,
	index,
	buried,
}: {
	view: EventView;
	index: number;
	/** Below the stack's visible few: still there, faded out. */
	buried: boolean;
}) {
	return (
		<div
			className="toast"
			data-leaving={view.leaving || undefined}
			data-buried={buried || undefined}
			style={{ "--i": index } as CSSProperties}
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
