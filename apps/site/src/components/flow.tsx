import type { CSSProperties, ReactNode, Ref } from "react";

import type { Stage } from "../lib/stage.ts";
import { cx } from "../lib/cx.ts";
import { Droplet } from "./droplet.tsx";
import { Label } from "./label.tsx";

/**
 * A flow on the glass: nodes joined by dashed pipes, on a frosted blueprint. The
 * hero draws the pipeline with it; the docs can draw theirs.
 */
export function FlowPanel({
	ref,
	label,
	roll,
	enter,
	children,
}: {
	ref?: Ref<HTMLElement>;
	/** What the flow shows, for a screen reader. */
	label: string;
	/** How far the roll has come, 0 to 1, for any RollBar inside. */
	roll: number;
	/** Arrives on first view after this many ms. */
	enter: number;
	children: ReactNode;
}) {
	return (
		<figure
			ref={ref}
			className="frame enter-materialize grid bg-panel bg-dots px-flow pt-6 pb-4.5 shadow-panel backdrop-blur-flow backdrop-saturate-150"
			style={{ "--d": enter, "--roll": roll } as CSSProperties}
			aria-label={label}
		>
			<span className="frame-foot" aria-hidden="true" />
			{children}
		</figure>
	);
}

/** An icon's tint: the edge in Cloudflare's orange, compute in blue, storage in magenta. */
const TONE = {
	neutral: "bg-raised text-strong",
	accent: "bg-accent/14 text-accent",
	compute: "bg-compute/14 text-compute",
	storage: "bg-storage/14 text-storage",
} as const;

/** A node: icon, title over subtitle, a count with its unit, and its droplets below. */
export function FlowNode({
	name,
	tone = "neutral",
	icon,
	title,
	subtitle,
	count,
	unit,
	drops,
}: {
	/** Names the node for whatever animates between nodes (`data-node`). */
	name: string;
	tone?: keyof typeof TONE;
	icon: ReactNode;
	title: string;
	subtitle: ReactNode;
	count: ReactNode;
	unit: string;
	/** FlowDrops waiting at the node; a node that holds none has no row for them. */
	drops?: ReactNode;
}) {
	return (
		<div
			className="relative z-1 grid grid-cols-node items-center gap-x-3.5 gap-y-1 rounded-lg bg-card px-4 py-3.5 shadow-node"
			data-node={name}
		>
			<span
				className={cx("row-span-2 grid size-9 place-items-center rounded-lg *:size-5", TONE[tone])}
				aria-hidden="true"
			>
				{icon}
			</span>
			<span className="text-small font-semibold text-strong">{title}</span>
			<span className="col-start-2 font-mono text-label leading-note text-muted">{subtitle}</span>
			<span className="col-start-3 row-span-2 text-end font-display text-count font-medium leading-none tabular-nums text-strong">
				{count}
				<small className="mt-1 block font-mono text-label leading-none uppercase tracking-label text-muted">
					{unit}
				</small>
			</span>
			{drops !== undefined && (
				<div className="col-span-full flex flex-wrap gap-0.75 not-empty:pt-1.5">{drops}</div>
			)}
		</div>
	);
}

/** One droplet waiting at a node, findable by its event's id (`data-drop`). */
export function FlowDrop({ id, stage }: { id: number; stage: Stage }) {
	return (
		<span data-drop={id}>
			<Droplet stage={stage} size="sm" />
		</span>
	);
}

/** The dashed pipe between two nodes, with what flows down it. */
export function FlowPipe({ children, long = false }: { children: ReactNode; long?: boolean }) {
	return (
		<div className={cx("connector relative grid items-center ps-13", long ? "h-15" : "h-11")}>
			<Label as="span" size="micro" tone="accent">
				{children}
			</Label>
		</div>
	);
}

/** The roll's progress, filling as --roll (from the FlowPanel) runs from 0 to 1. */
export function RollBar() {
	return (
		<span
			className="ms-2 inline-block h-1 w-16 overflow-hidden rounded-sm bg-raised align-middle"
			aria-hidden="true"
		>
			<i className="block size-full origin-left scale-x-(--roll) bg-accent rtl:origin-right" />
		</span>
	);
}

/** The flow's foot: what each droplet colour means, and a note. */
export function FlowFoot({ children }: { children: ReactNode }) {
	return (
		<figcaption className="mt-4 flex flex-wrap justify-between gap-x-4 gap-y-2 text-label text-muted">
			<ul className="flex list-none gap-3.5" aria-label="Droplet colours">
				{(["recorded", "sent", "landed"] as const).map((stage) => (
					<li key={stage} className="inline-flex items-center gap-1.5">
						<Droplet stage={stage} size="sm" /> {stage}
					</li>
				))}
			</ul>
			<span>{children}</span>
		</figcaption>
	);
}
