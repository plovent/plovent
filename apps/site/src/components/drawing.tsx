import type { CSSProperties, PointerEvent, ReactNode, Ref } from "react";

import { cx } from "../lib/cx.ts";

/**
 * An Anatomy drawing (scripts/anatomy): an isometric machine a build script
 * wrote as SVG markup. It renders empty, holding its shape; live code fills it
 * through `ref` and moves it. The hero's mini rack is one. Its styles are the
 * `drawing` utilities in styles/components.css.
 */
export function Drawing({
	ref,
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
		<button
			type="button"
			className="drawing-stage"
			aria-label={action}
			data-plovent-no-autocapture
			onClick={onSend}
		>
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
 * A drawing on its plate: a pane of frosted glass dense enough to keep small
 * type legible over any sky, with the drawing's key in its empty top corner
 * where there is room, under it where not.
 */
export function DrawingPlate({
	label,
	enter,
	drawing,
	items,
	focus,
	onFocus,
	status,
}: {
	/** What the plate shows, for a screen reader. */
	label: string;
	/** Arrives on first view after this many ms. */
	enter: number;
	drawing: ReactNode;
	items: readonly DrawingKeyItem[];
	focus: string | null;
	/** A line of the key pointed at, or left. */
	onFocus: (id: string | null) => void;
	/** What just happened, for a screen reader; visually hidden. */
	status: string;
}) {
	return (
		<figure
			className="frame enter-materialize bg-dots bg-glass p-flow shadow-panel backdrop-blur-flow backdrop-saturate-150"
			style={{ "--d": enter } as CSSProperties}
			aria-label={label}
		>
			<span className="frame-foot" aria-hidden="true" />
			<div className="@container relative">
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
									focus === item.id ? "text-strong" : "text-ink",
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
			<output className="sr-only">{status}</output>
		</figure>
	);
}
