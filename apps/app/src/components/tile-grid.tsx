/**
 * The markup a dashboard's tiles are laid out with: the 12-column grid, a
 * tile at its box on it (the `dashboard-grid` and `dashboard-tile`
 * utilities), a handle a tile is dragged and moved by from the keyboard, a
 * corner it is resized by, a named group of choices, and what a move did,
 * said to a screen reader.
 */

import { ArrowsOutSimpleIcon, DotsSixVerticalIcon } from "@phosphor-icons/react";
import { cx } from "@plovent/ui";
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode, Ref } from "react";

/** The grid, one column below 64rem. */
export function TileGrid({ ref, children }: { ref?: Ref<HTMLDivElement>; children: ReactNode }) {
	return (
		<div ref={ref} className="dashboard-grid">
			{children}
		</div>
	);
}

/** A tile at its box: `x` and `y` from 0, `w` and `h` in the grid's columns and rows. */
export function GridTile({
	id,
	box,
	held,
	children,
}: {
	id: number;
	box: { x: number; y: number; w: number; h: number };
	/** Held by the pointer, moving or resizing. */
	held?: boolean;
	children: ReactNode;
}) {
	return (
		<div
			data-tile={id}
			className={cx(
				"dashboard-tile relative rounded-lg",
				held && "z-10 opacity-90 outline-2 outline-offset-2 outline-kumo-brand",
			)}
			style={{ "--x": box.x + 1, "--y": box.y + 1, "--w": box.w, "--h": box.h } as CSSProperties}
		>
			{children}
		</div>
	);
}

/** What a handle hears: the keys, and a pointer it holds from its press to its release. */
export interface HandleEvents {
	onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
	onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void;
	onPointerMove: (event: PointerEvent<HTMLButtonElement>) => void;
	onPointerUp: (event: PointerEvent<HTMLButtonElement>) => void;
	onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => void;
	onLostPointerCapture: (event: PointerEvent<HTMLButtonElement>) => void;
}

/** Pressed, a handle gives a little: 160ms, as every button does. */
export const PRESS =
	"touch-none transition-transform duration-160 ease-out focus-visible:outline-2 focus-visible:outline-kumo-brand active:scale-97 motion-reduce:transition-none motion-reduce:active:scale-100";

/** A tile's handle: dragged, it carries the tile; focused, the arrow keys move it. */
export function DragHandle({
	label,
	name,
	...events
}: HandleEvents & {
	label: string;
	/** What finds it again once the tile has moved: `data-arrange`. */
	name: string;
}) {
	return (
		<button
			type="button"
			data-arrange={name}
			aria-label={label}
			className={cx(
				"cursor-grab rounded p-1 text-kumo-subtle hover:bg-kumo-tint active:cursor-grabbing",
				PRESS,
			)}
			{...events}
		>
			<DotsSixVerticalIcon size={18} aria-hidden />
		</button>
	);
}

/** A tile's corner: dragged, or from the arrow keys, it resizes the tile. */
export function ResizeHandle({
	label,
	name,
	...events
}: HandleEvents & {
	label: string;
	/** What finds it again once the tile has moved: `data-arrange`. */
	name: string;
}) {
	return (
		<button
			type="button"
			data-arrange={name}
			aria-label={label}
			className={cx(
				"absolute end-0.5 bottom-0.5 cursor-nwse-resize rounded p-1 text-kumo-subtle hover:bg-kumo-tint",
				PRESS,
			)}
			{...events}
		>
			<ArrowsOutSimpleIcon size={14} aria-hidden className="rotate-90" />
		</button>
	);
}

/**
 * Shown where the grid has its twelve columns (64rem and wider), where tiles
 * are arranged; `narrow`, only where it's one column.
 */
export function GridWidth({ narrow, children }: { narrow?: boolean; children: ReactNode }) {
	return (
		<span className={narrow ? "contents lg:hidden" : "contents max-lg:hidden"}>{children}</span>
	);
}

/** Choices named as one, as Kumo's tabs aren't. */
export function ChoiceGroup({ label, children }: { label: string; children: ReactNode }) {
	return (
		<fieldset aria-label={label} className="min-w-0">
			{children}
		</fieldset>
	);
}

/** What just changed, said to a screen reader and never shown. */
export function Announce({ children }: { children: ReactNode }) {
	return (
		<p className="sr-only" aria-live="polite">
			{children}
		</p>
	);
}
