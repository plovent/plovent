/**
 * The markup of a list put in order by hand (`lib/drag-list.ts`): the
 * palette new rows are dragged from, the canvas or plain list they land on,
 * a row with its handle and a line where what is dragged would land, a block
 * closed and open, the buttons that move one, and the label that follows the
 * pointer.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { ArrowDownIcon, ArrowUpIcon, DotsSixVerticalIcon, type Icon } from "@phosphor-icons/react";
import { cx } from "@plovent/ui";
import type { KeyboardEvent, PointerEvent, ReactNode, Ref } from "react";

import { Announce, PRESS } from "./tile-grid.tsx";

/** The palette beside what is built; above it where there is no room beside. */
export function BuilderColumns({
	palette,
	above,
	children,
}: {
	palette: ReactNode;
	/** Always above, where the list has only part of the page's width. */
	above?: boolean;
	children: ReactNode;
}) {
	return (
		<div className={cx("flex flex-col gap-4", !above && "lg:flex-row lg:items-start")}>
			<div
				className={cx(
					"flex flex-wrap gap-1.5",
					!above && "lg:sticky lg:top-4 lg:w-44 lg:shrink-0 lg:flex-col",
				)}
			>
				{palette}
			</div>
			<div className="min-w-0 flex-1">{children}</div>
		</div>
	);
}

/** A kind of row: pressed, it is added; dragged by a mouse, it is put where it is let go. */
export function PaletteItem({
	icon: Glyph,
	label,
	onClick,
	onPointerDown,
}: {
	icon?: Icon;
	label: string;
	onClick: () => void;
	onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void;
}) {
	return (
		<button
			type="button"
			aria-label={`Add ${label}`}
			onClick={onClick}
			onPointerDown={onPointerDown}
			className={cx(
				"flex cursor-grab items-center gap-2 rounded-md border border-kumo-line bg-kumo-base px-2.5 py-1.5 text-start text-sm text-kumo-default select-none hover:bg-kumo-tint",
				"transition-transform duration-160 ease-out focus-visible:outline-2 focus-visible:outline-kumo-brand active:scale-97 motion-reduce:transition-none motion-reduce:active:scale-100",
			)}
		>
			{Glyph && <Glyph size={16} aria-hidden className="shrink-0 text-kumo-subtle" />}
			{label}
		</button>
	);
}

/** What is being built of blocks. */
export function Canvas({
	ref,
	empty,
	over,
	children,
}: {
	ref: Ref<HTMLElement>;
	/** What is said where nothing is in it yet. */
	empty: string | null;
	/** A block is held over it. */
	over: boolean;
	children: ReactNode;
}) {
	return (
		<div
			ref={ref as Ref<HTMLDivElement>}
			className={cx(
				"relative flex flex-col rounded-lg border bg-kumo-base p-2",
				over ? "border-kumo-brand" : "border-kumo-line",
			)}
		>
			{empty !== null && (
				<p className="m-1 rounded-md border border-dashed border-kumo-line px-4 py-10 text-center text-sm text-kumo-subtle">
					{empty}
				</p>
			)}
			{children}
		</div>
	);
}

/** Rows put in order, with no frame of their own. */
export function DragList({
	ref,
	as: Tag = "div",
	children,
}: {
	ref: Ref<HTMLElement>;
	as?: "div" | "ol";
	children: ReactNode;
}) {
	return (
		<Tag ref={ref as Ref<HTMLDivElement & HTMLOListElement>} className="flex flex-col gap-2">
			{children}
		</Tag>
	);
}

/** A row put in order, its handle at its start (`useDragList`'s `row`). */
export function DragRow({
	id,
	name,
	held,
	line,
	look = "plain",
	as: Tag = "div",
	onHold,
	onStep,
	children,
}: {
	id: number;
	/** What it is called to a screen reader. */
	name: string;
	/** Held by the pointer: drawn faint where it was. */
	held: boolean;
	/** What is dragged would land before or after it. */
	line: "before" | "after" | null;
	/** On a canvas, a block has an edge: seen when pointed at, open, or wrong. */
	look?: "plain" | "block" | "open" | "wrong";
	as?: "div" | "li";
	onHold: (event: PointerEvent<HTMLButtonElement>) => void;
	onStep: (by: -1 | 1) => void;
	children: ReactNode;
}) {
	const keyed = (event: KeyboardEvent<HTMLButtonElement>) => {
		const by = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : null;
		if (by === null) return;
		event.preventDefault();
		onStep(by);
	};
	return (
		<Tag
			data-row={id}
			className={cx(
				"relative flex items-start gap-1",
				look !== "plain" && "rounded-md border p-1",
				look === "block" && "border-transparent hover:border-kumo-line",
				look === "open" && "border-kumo-brand",
				look === "wrong" && "border-kumo-danger",
				held && "opacity-40",
			)}
		>
			{line && (
				<span
					aria-hidden
					className={cx(
						"pointer-events-none absolute inset-x-0 z-10 h-0.5 rounded-full bg-kumo-brand",
						look === "plain"
							? line === "before"
								? "-top-1.5"
								: "-bottom-1.5"
							: line === "before"
								? "-top-0.5"
								: "-bottom-0.5",
					)}
				/>
			)}
			<button
				type="button"
				data-move={`handle:${id}`}
				aria-label={`Move ${name}: drag it, or use the up and down arrow keys`}
				onPointerDown={onHold}
				onKeyDown={keyed}
				className={cx(
					"shrink-0 cursor-grab rounded p-1.5 text-kumo-subtle hover:bg-kumo-tint active:cursor-grabbing",
					look !== "plain" && "mt-1",
					PRESS,
				)}
			>
				<DotsSixVerticalIcon size={18} aria-hidden />
			</button>
			<div className="min-w-0 flex-1">{children}</div>
		</Tag>
	);
}

/** A row's moves by a press, for whoever does not drag (`useDragList`'s `steps`). */
export function MoveButtons({
	id,
	name,
	first,
	last,
	onStep,
}: {
	id: number;
	name: string;
	first: boolean;
	last: boolean;
	onStep: (by: -1 | 1) => void;
}) {
	return (
		<>
			<Button
				size="sm"
				variant="ghost"
				shape="square"
				icon={<ArrowUpIcon />}
				data-move={`up:${id}`}
				aria-label={`Move ${name} up`}
				disabled={first}
				onClick={() => onStep(-1)}
			/>
			<Button
				size="sm"
				variant="ghost"
				shape="square"
				icon={<ArrowDownIcon />}
				data-move={`down:${id}`}
				aria-label={`Move ${name} down`}
				disabled={last}
				onClick={() => onStep(1)}
			/>
		</>
	);
}

/** A block, or the button, drawn as the form shows it: pressed, it opens to be changed. */
export function OpensBlock({
	label,
	onClick,
	children,
}: {
	label: string;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			aria-label={label}
			onClick={onClick}
			className="block w-full cursor-pointer rounded p-2 text-start focus-visible:outline-2 focus-visible:outline-kumo-brand"
		>
			{children}
		</button>
	);
}

/** What stands under the blocks, in line with them past their handles. */
export function UnderBlocks({ children }: { children: ReactNode }) {
	return <div className="p-1 ps-10">{children}</div>;
}

/** A block open to be changed. */
export function OpenBlock({ children }: { children: ReactNode }) {
	return <div className="p-2">{children}</div>;
}

/** What is dragged, beside the pointer: `useDragList` moves it, a frame at a time. */
function Dragged({ ref, label }: { ref: Ref<HTMLDivElement>; label: string | null }) {
	return (
		<div
			ref={ref}
			aria-hidden
			className={cx(
				"pointer-events-none fixed start-0 top-0 z-50 rounded-md border border-kumo-brand bg-kumo-base px-3 py-1.5 text-sm shadow-lg first-letter:uppercase",
				label === null && "hidden",
			)}
		>
			{label}
		</div>
	);
}

/** What a list drags beside the pointer, and what is said of a move (`useDragList`'s `ends`). */
export function DragEnds({
	label,
	name,
	said,
}: {
	label: Ref<HTMLDivElement>;
	/** What is dragged; null for nothing. */
	name: string | null;
	said: string;
}) {
	return (
		<>
			<Announce>{said}</Announce>
			<Dragged ref={label} label={name} />
		</>
	);
}
