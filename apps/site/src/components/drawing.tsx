import type { PointerEvent, ReactNode, Ref } from "react";

import { cx } from "../lib/cx.ts";
import { Label } from "./label.tsx";

/**
 * An Anatomy drawing (scripts/anatomy): an isometric machine a build script
 * wrote as SVG markup, painted by the server and then moved by live code
 * through `ref`. The hero's rain gauge is one. Its styles are the `drawing`
 * utilities in styles/components.css.
 */
export function Drawing({
	ref,
	markup,
	width,
	height,
	label,
	action,
	focus,
	onSend,
	onPoint,
	onLeave,
}: {
	ref: Ref<SVGSVGElement>;
	/** The drawing at rest, as the build wrote it. Empty in a browser's own render: see `art`. */
	markup: string;
	width: number;
	height: number;
	/** What the drawing shows, for a screen reader. */
	label: string;
	/** What pressing it does. */
	action: string;
	/** The stage whose parts are lit (`data-group`); the rest step back. */
	focus: string | null;
	onSend: () => void;
	onPoint: (event: PointerEvent<SVGSVGElement>) => void;
	onLeave: () => void;
}) {
	return (
		<button type="button" className="drawing-stage" aria-label={action} onClick={onSend}>
			<svg
				ref={ref}
				className="drawing"
				viewBox={`0 0 ${width} ${height}`}
				// oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a drawing made inline is an image to a screen reader, and an <img> can't be moved
				role="img"
				aria-label={label}
				data-focus={focus ?? undefined}
				onPointerOver={onPoint}
				onPointerLeave={onLeave}
				// oxlint-disable-next-line react/no-danger -- the build's own drawing (a .gen.ts constant), never input: the server paints it once and the browser keeps that copy
				dangerouslySetInnerHTML={{ __html: markup }}
				suppressHydrationWarning
			/>
		</button>
	);
}

export interface DrawingKeyItem {
	/** The `data-group` of the parts this line names. */
	readonly id: string;
	readonly swatch: ReactNode;
	readonly label: string;
	readonly value: ReactNode;
}

/**
 * A drawing on its plate: its number and title over it, how to use it and its
 * live readout under it, and its key in the drawing's empty corner where there
 * is room, under it where not.
 */
export function DrawingPlate({
	fig,
	title,
	hint,
	readout,
	drawing,
	items,
	focus,
	onFocus,
	status,
	foot,
}: {
	fig: string;
	title: string;
	hint: string;
	readout: string;
	drawing: ReactNode;
	items: readonly DrawingKeyItem[];
	focus: string | null;
	/** A line of the key pointed at, or left. */
	onFocus: (id: string | null) => void;
	/** What just happened, for a screen reader; visually hidden. */
	status: string;
	foot: ReactNode;
}) {
	return (
		<div className="@container grid gap-y-1.5">
			<div className="flex items-baseline justify-between gap-4">
				<Label as="span" size="micro">
					{fig}
				</Label>
				<Label as="span" size="micro">
					{title}
				</Label>
			</div>
			<div className="relative">
				{drawing}
				<dl className="drawing-key">
					{items.map((item) => (
						<div
							key={item.id}
							className="grid grid-cols-key items-center gap-x-2"
							onPointerEnter={() => onFocus(item.id)}
							onPointerLeave={() => onFocus(null)}
						>
							{item.swatch}
							<dt
								className={cx(
									"truncate text-label transition-colors duration-200 ease-gentle",
									focus === item.id ? "text-strong" : "text-muted",
								)}
							>
								{item.label}
							</dt>
							<dd className="whitespace-nowrap text-end font-mono text-label tabular-nums text-strong">
								{item.value}
							</dd>
						</div>
					))}
				</dl>
			</div>
			<div className="flex items-baseline justify-between gap-4">
				<Label as="span" size="micro">
					{hint}
				</Label>
				<Label as="span" size="micro">
					<span className="tabular-nums">{readout}</span>
				</Label>
			</div>
			<output className="sr-only">{status}</output>
			<p className="mt-1.5 text-label text-muted">{foot}</p>
		</div>
	);
}
