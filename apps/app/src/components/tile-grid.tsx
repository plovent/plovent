/**
 * The markup a dashboard's tiles are laid out with: the 12-column grid, a
 * tile at its box on it (the `dashboard-grid` and `dashboard-tile`
 * utilities), a handle a tile is dragged and moved by from the keyboard, a
 * named group of choices, and what a move did, said to a screen reader.
 */

import { DotsSixVerticalIcon } from "@phosphor-icons/react";
import { cx } from "@plovent/ui";
import type { CSSProperties, DragEvent, KeyboardEvent, ReactNode, Ref } from "react";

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
	dimmed,
	onDragOver,
	onDrop,
	children,
}: {
	id: number;
	box: { x: number; y: number; w: number; h: number };
	/** Being dragged. */
	dimmed?: boolean;
	onDragOver?: (event: DragEvent) => void;
	onDrop?: (event: DragEvent) => void;
	children: ReactNode;
}) {
	return (
		<div
			data-tile={id}
			className={cx("dashboard-tile", dimmed && "opacity-50")}
			style={{ "--x": box.x + 1, "--y": box.y + 1, "--w": box.w, "--h": box.h } as CSSProperties}
			onDragOver={onDragOver}
			onDrop={onDrop}
		>
			{children}
		</div>
	);
}

/** A tile's handle: dragged, it carries the tile; focused, the arrow keys move it. */
export function DragHandle({
	label,
	name,
	onKeyDown,
	onDragStart,
	onDragEnd,
}: {
	label: string;
	/** What finds it again once the tile has moved: `data-arrange`. */
	name: string;
	onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
	onDragStart: (event: DragEvent<HTMLButtonElement>) => void;
	onDragEnd: () => void;
}) {
	return (
		<button
			type="button"
			draggable
			data-arrange={name}
			aria-label={label}
			className="cursor-grab rounded p-1 text-kumo-subtle hover:bg-kumo-tint focus-visible:outline-2 focus-visible:outline-kumo-brand active:cursor-grabbing"
			onKeyDown={onKeyDown}
			onDragStart={onDragStart}
			onDragEnd={onDragEnd}
		>
			<DotsSixVerticalIcon size={18} aria-hidden />
		</button>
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
