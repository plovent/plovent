/**
 * The markup a form is built with on the Forms page: the palette its blocks
 * are dragged from, the form drawn as it will stand with a line where a
 * dragged block would land, each block's handle, its controls drawn but not
 * live, and the label that follows the pointer.
 */

import { CaretDownIcon, DotsSixVerticalIcon, type Icon } from "@phosphor-icons/react";
import { cx } from "@plovent/ui";
import type { KeyboardEvent, PointerEvent, ReactNode, Ref } from "react";

import { PRESS } from "./tile-grid.tsx";

/** The palette beside the form; above it where there is no room beside. */
export function BuilderColumns({ palette, children }: { palette: ReactNode; children: ReactNode }) {
	return (
		<div className="flex flex-col gap-4 lg:flex-row lg:items-start">
			<div className="flex flex-wrap gap-1.5 lg:sticky lg:top-4 lg:w-44 lg:shrink-0 lg:flex-col">
				{palette}
			</div>
			<div className="min-w-0 flex-1">{children}</div>
		</div>
	);
}

/** A kind of block: pressed, it is added; dragged by a mouse, it is put where it is let go. */
export function PaletteItem({
	icon: Glyph,
	label,
	onClick,
	onPointerDown,
}: {
	icon: Icon;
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
			<Glyph size={16} aria-hidden className="shrink-0 text-kumo-subtle" />
			{label}
		</button>
	);
}

/** The form being built. */
export function Canvas({
	ref,
	empty,
	over,
	children,
}: {
	ref: Ref<HTMLDivElement>;
	/** Nothing in it yet. */
	empty: boolean;
	/** A block is held over it. */
	over: boolean;
	children: ReactNode;
}) {
	return (
		<div
			ref={ref}
			className={cx(
				"relative flex flex-col rounded-lg border bg-kumo-base p-2",
				over ? "border-kumo-brand" : "border-kumo-line",
			)}
		>
			{empty && (
				<p className="m-1 rounded-md border border-dashed border-kumo-line px-4 py-10 text-center text-sm text-kumo-subtle">
					Drag a block here, or press one to add it.
				</p>
			)}
			{children}
		</div>
	);
}

/** A block on the form, its handle at its start. */
export function CanvasBlock({
	id,
	name,
	selected,
	held,
	line,
	wrong,
	onHold,
	onMove,
	children,
}: {
	id: number;
	/** What it is called to a screen reader. */
	name: string;
	selected: boolean;
	/** Held by the pointer: drawn faint where it was. */
	held: boolean;
	/** The dragged block would land before or after it. */
	line: "before" | "after" | null;
	wrong: boolean;
	onHold: (event: PointerEvent<HTMLButtonElement>) => void;
	onMove: (by: -1 | 1) => void;
	children: ReactNode;
}) {
	const keyed = (event: KeyboardEvent<HTMLButtonElement>) => {
		const by = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : null;
		if (by === null) return;
		event.preventDefault();
		onMove(by);
	};
	return (
		<div
			data-block={id}
			className={cx(
				"relative flex items-start gap-1 rounded-md border p-1",
				selected
					? "border-kumo-brand"
					: wrong
						? "border-kumo-danger"
						: "border-transparent hover:border-kumo-line",
				held && "opacity-40",
			)}
		>
			{line && (
				<div
					aria-hidden
					className={cx(
						"pointer-events-none absolute inset-x-0 z-10 h-0.5 rounded-full bg-kumo-brand",
						line === "before" ? "-top-0.5" : "-bottom-0.5",
					)}
				/>
			)}
			<button
				type="button"
				data-handle={id}
				aria-label={`Move ${name}: drag it, or use the up and down arrow keys`}
				onPointerDown={onHold}
				onKeyDown={keyed}
				className={cx(
					"mt-1 shrink-0 cursor-grab rounded p-1.5 text-kumo-subtle hover:bg-kumo-tint active:cursor-grabbing",
					PRESS,
				)}
			>
				<DotsSixVerticalIcon size={18} aria-hidden />
			</button>
			<div className="min-w-0 flex-1">{children}</div>
		</div>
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

const BOX = "rounded-md border border-kumo-line bg-kumo-tint text-sm text-kumo-subtle";

/** What a block looks like on the form, none of it live. */
export function BlockPicture({
	look,
	label,
	required,
	placeholder,
	help,
	choices,
}: {
	look: "heading" | "words" | "line" | "area" | "select" | "radio" | "ticks" | "tick";
	label: string;
	required: boolean;
	placeholder: string;
	help: string;
	choices: readonly string[];
}) {
	if (look === "heading")
		return <span className="block text-lg font-semibold wrap-anywhere">{label}</span>;
	if (look === "words")
		return <span className="block text-sm whitespace-pre-wrap wrap-anywhere">{label}</span>;
	const mark = (round: boolean) => (
		<span
			className={cx(
				"size-4 shrink-0 border border-kumo-line bg-kumo-tint",
				round ? "rounded-full" : "rounded",
			)}
		/>
	);
	const title = (
		<span className="text-sm font-medium wrap-anywhere">
			{label}
			{required && <span className="text-kumo-danger"> *</span>}
		</span>
	);
	return (
		<span className="flex flex-col gap-1.5">
			{look === "tick" ? (
				<span className="flex items-center gap-2">
					{mark(false)}
					{title}
				</span>
			) : (
				title
			)}
			{look === "line" && (
				<span className={cx(BOX, "flex h-9 items-center truncate px-3")}>{placeholder}</span>
			)}
			{look === "area" && (
				<span className={cx(BOX, "block h-20 overflow-hidden px-3 py-2")}>{placeholder}</span>
			)}
			{look === "select" && (
				<span className={cx(BOX, "flex h-9 items-center justify-between px-3")}>
					Choose one
					<CaretDownIcon size={14} aria-hidden />
				</span>
			)}
			{(look === "radio" || look === "ticks") &&
				choices.map((choice) => (
					<span key={choice} className="flex items-center gap-2 text-sm wrap-anywhere">
						{mark(look === "radio")}
						{choice}
					</span>
				))}
			{help && <span className="text-xs text-kumo-subtle wrap-anywhere">{help}</span>}
		</span>
	);
}

/** The form's own button, as it is drawn. */
export function ButtonPicture({ children }: { children: ReactNode }) {
	return (
		<span className="inline-flex h-9 items-center rounded-md bg-kumo-brand px-4 text-sm font-medium text-white">
			{children}
		</span>
	);
}

/** What is dragged, beside the pointer: `useBlockDrag` moves it, a frame at a time. */
export function Dragged({ ref, label }: { ref: Ref<HTMLDivElement>; label: string | null }) {
	return (
		<div
			ref={ref}
			aria-hidden
			className={cx(
				"pointer-events-none fixed start-0 top-0 z-50 rounded-md border border-kumo-brand bg-kumo-base px-3 py-1.5 text-sm shadow-lg",
				label === null && "hidden",
			)}
		>
			{label}
		</div>
	);
}
