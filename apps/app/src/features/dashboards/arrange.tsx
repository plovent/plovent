/**
 * A dashboard's tiles arranged by hand (`layout.ts`) on a wide screen: each
 * dragged by its handle to any cell, the others moving out of its way, or
 * moved up, down, left or right by its buttons or, from its handle, by the
 * arrow keys; resized from its corner, by dragging or by the arrow keys, or
 * made small, medium or large and short, medium or tall; then saved, every
 * tile whose box changed in one `PATCH`. A drag holds the pointer, and
 * Escape puts the tile back where the drag began. What moved is said to a
 * screen reader, and the focus stays on what moved it.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation } from "@tanstack/react-query";
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";

import { Card } from "../../components/cards.tsx";
import { Segmented } from "../../components/shell.tsx";
import {
	Announce,
	ChoiceGroup,
	DragHandle,
	GridWidth,
	ResizeHandle,
} from "../../components/tile-grid.tsx";
import { changeDashboard, type SavedDashboard } from "../../lib/api.ts";
import { useProject } from "../../lib/search.ts";
import { changeKey, useRefresh } from "./changed.tsx";
import {
	type Box,
	boxOf,
	canStep,
	COLUMNS,
	type Direction,
	HEIGHTS,
	inReadingOrder,
	layoutChanges,
	lineTop,
	moveTile,
	nearestLine,
	type Placed,
	resizeTile,
	type Rows,
	same,
	step,
	WIDTHS,
} from "./layout.ts";

const ARROWS: Record<string, Direction> = {
	ArrowUp: "up",
	ArrowDown: "down",
	ArrowLeft: "left",
	ArrowRight: "right",
};

const MOVES: ReadonlyArray<{ direction: Direction; icon: typeof ArrowUpIcon }> = [
	{ direction: "up", icon: ArrowUpIcon },
	{ direction: "down", icon: ArrowDownIcon },
	{ direction: "left", icon: ArrowLeftIcon },
	{ direction: "right", icon: ArrowRightIcon },
];

/** Where a tile is, said: its first row and its first column. */
function whereIs(tiles: readonly Placed[], id: number) {
	const box = boxOf(tiles, id);
	return box ? `row ${box.y + 1}, column ${box.x + 1} of ${COLUMNS}` : "";
}

/** A tile's size, said. */
function sizeOf(tiles: readonly Placed[], id: number) {
	const box = boxOf(tiles, id);
	return box ? `${box.w} columns wide and ${box.h} rows high` : "";
}

export interface Arranging {
	tiles: Placed[];
	/** A move or a resize, said aloud, the focus kept on `focus`. */
	change: (tiles: Placed[], said: string, focus?: string) => void;
	/** The tile held by the pointer, and the tiles' order when it was taken: kept while it's held. */
	held: { id: number; order: number[] } | null;
	hold: (id: number | null) => void;
}

/** The arrangement being made: the tiles, what was last said, and where the focus goes back to. */
export function useArranging(start: () => Placed[]) {
	const [tiles, setTiles] = useState<Placed[] | null>(null);
	const [said, setSaid] = useState("");
	const [focus, setFocus] = useState<string | null>(null);
	const [held, setHeld] = useState<Arranging["held"]>(null);
	const grid = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!focus || !grid.current) return;
		const [id] = focus.split(":");
		const button = grid.current.querySelector<HTMLButtonElement>(`[data-arrange="${focus}"]`);
		const target =
			button && !button.disabled
				? button
				: grid.current.querySelector<HTMLButtonElement>(`[data-arrange="${id}:handle"]`);
		target?.focus();
		setFocus(null);
	}, [focus]);
	const arranging: Arranging | null = tiles && {
		tiles,
		change: (next, words, at) => {
			setTiles(next);
			setSaid(words);
			if (at) setFocus(at);
		},
		held,
		hold: (id) =>
			setHeld(id === null ? null : { id, order: inReadingOrder(tiles).map((one) => one.id) }),
	};
	return {
		arranging,
		said,
		grid,
		begin: () => {
			setTiles(start());
			setSaid("");
		},
		end: () => {
			setTiles(null);
			setHeld(null);
		},
	};
}

/** The bar above the tiles while they're arranged: how, and Save or Cancel. */
export function ArrangeBar({
	dashboard,
	tiles,
	said,
	onDone,
}: {
	dashboard: SavedDashboard;
	tiles: readonly Placed[];
	said: string;
	onDone: () => void;
}) {
	const project = useProject();
	const refresh = useRefresh();
	const changes = layoutChanges(dashboard.tiles, tiles);
	const save = useMutation({
		mutationKey: changeKey(project.id, dashboard.id),
		mutationFn: () => changeDashboard(project.id, dashboard.id, { tiles: changes }),
		onSuccess: onDone,
		onSettled: refresh,
	});
	return (
		<Card title="Arranging the tiles" wide>
			<Stack gap="s">
				<Text variant="small" tone="muted" wrap="pretty">
					<GridWidth>
						Drag a tile by its handle to any place, or move it with its arrows or the arrow keys
						from its handle; the others move out of its way. Resize it from its corner, by dragging
						or with the arrow keys, or size it small, medium or large, and short to tall. Nothing is
						saved until you save.
					</GridWidth>
					<GridWidth narrow>
						The tiles are arranged on a wider screen: here they stand one above another.
					</GridWidth>
				</Text>
				<Announce>{said}</Announce>
				<Row gap="xs">
					<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onDone}>
						Cancel
					</Button>
					<Button
						size="sm"
						variant="primary"
						loading={save.isPending}
						onClick={() => (changes.length ? save.mutate() : onDone())}
					>
						Save the layout
					</Button>
				</Row>
			</Stack>
		</Card>
	);
}

/** The grid as drawn when a drag begins: a column's step and its rows, in pixels. */
interface Measured {
	step: number;
	rows: Rows;
}

const pixels = (value: string, otherwise: number) => {
	const number = Number.parseFloat(value);
	return Number.isFinite(number) ? number : otherwise;
};

/** The grid a handle is on, measured: its columns' step, and each row's height as drawn. */
function measure(handle: HTMLElement): Measured {
	const grid = handle.closest<HTMLElement>(".dashboard-grid");
	const rem = pixels(getComputedStyle(document.documentElement).fontSize, 16);
	if (!grid) return { step: 80, rows: { heights: [], gap: rem, least: 3.5 * rem } };
	const style = getComputedStyle(grid);
	const columnGap = pixels(style.columnGap, rem);
	const width = grid.getBoundingClientRect().width;
	const heights = style.gridTemplateRows
		.split(/\s+/)
		.map((one) => (one.endsWith("px") ? Number.parseFloat(one) : Number.NaN))
		.filter(Number.isFinite);
	return {
		step: Math.max((width + columnGap) / COLUMNS, 1),
		rows: { heights, gap: pixels(style.rowGap, rem), least: 3.5 * rem },
	};
}

/** A drag by a tile's handle or corner: where the pointer and the tiles were when it began. */
interface Drag {
	pointer: number;
	x: number;
	y: number;
	box: Box;
	tiles: Placed[];
	measured: Measured;
}

/**
 * A handle's pointer drag: the pointer held from its press, the tiles
 * arranged afresh from where they were at each move (`to`), said once it's
 * let go, and put back on Escape.
 */
function usePointerDrag(
	arranging: Arranging,
	id: number,
	to: (drag: Drag, dx: number, dy: number) => Placed[],
	said: (tiles: Placed[]) => string,
	focus: string,
) {
	const drag = useRef<Drag | null>(null);
	const { tiles, change, hold } = arranging;
	const finish = (put: Placed[] | null) => {
		const was = drag.current;
		drag.current = null;
		hold(null);
		if (!was) return;
		const next = put ?? was.tiles;
		if (same(next, was.tiles)) {
			// Pressed and let go, or put back: the tiles as they were, nothing to say but that.
			if (!same(tiles, was.tiles)) change(was.tiles, "Put back where it was.", focus);
			return;
		}
		change(next, said(next), focus);
	};
	return {
		onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
			if (event.button !== 0) return;
			const box = boxOf(tiles, id);
			if (!box) return;
			event.preventDefault();
			event.currentTarget.focus();
			event.currentTarget.setPointerCapture?.(event.pointerId);
			drag.current = {
				pointer: event.pointerId,
				x: event.clientX,
				y: event.clientY,
				box,
				tiles,
				measured: measure(event.currentTarget),
			};
			hold(id);
		},
		onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
			const now = drag.current;
			if (!now || event.pointerId !== now.pointer) return;
			const next = to(now, event.clientX - now.x, event.clientY - now.y);
			if (!same(next, tiles)) change(next, "");
		},
		onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
			if (drag.current?.pointer === event.pointerId) finish(tiles);
		},
		onPointerCancel: () => finish(null),
		// Let go of without a pointerup: kept where it was dragged to.
		onLostPointerCapture: () => finish(tiles),
		onKeyDownWhileHeld: (event: KeyboardEvent<HTMLButtonElement>) => {
			if (!drag.current) return false;
			if (event.key === "Escape") finish(null);
			event.preventDefault();
			return true;
		},
	};
}

/** A tile's own controls while arranging: its moves and its handle. */
export function MoveButtons({
	arranging,
	id,
	name,
}: {
	arranging: Arranging;
	id: number;
	name: string;
}) {
	const { tiles, change } = arranging;
	const go = (direction: Direction, focus: string) => {
		if (!canStep(tiles, id, direction)) return;
		const next = step(tiles, id, direction);
		change(next, `${name} moved ${direction}: ${whereIs(next, id)}.`, focus);
	};
	const { onKeyDownWhileHeld, ...pointer } = usePointerDrag(
		arranging,
		id,
		(drag, dx, dy) => {
			const { box, measured } = drag;
			return moveTile(drag.tiles, id, {
				x: box.x + Math.round(dx / measured.step),
				y: nearestLine(measured.rows, lineTop(measured.rows, box.y) + dy),
			});
		},
		(next) => `${name} moved: ${whereIs(next, id)}.`,
		`${id}:handle`,
	);
	return (
		<Row gap="2xs" alignItems="center">
			<DragHandle
				name={`${id}:handle`}
				label={`Move ${name}: drag it, or use the arrow keys`}
				onKeyDown={(event) => {
					if (onKeyDownWhileHeld(event)) return;
					const direction = ARROWS[event.key];
					if (!direction) return;
					event.preventDefault();
					go(direction, `${id}:handle`);
				}}
				{...pointer}
			/>
			{MOVES.map(({ direction, icon: Icon }) => (
				<Button
					key={direction}
					size="sm"
					variant="ghost"
					shape="square"
					icon={<Icon />}
					data-arrange={`${id}:${direction}`}
					aria-label={`Move ${name} ${direction}`}
					disabled={!canStep(tiles, id, direction)}
					onClick={() => go(direction, `${id}:${direction}`)}
				/>
			))}
		</Row>
	);
}

/** The keys that resize from the corner: a column or a row at a time. */
const RESIZES: Record<string, { w?: number; h?: number }> = {
	ArrowRight: { w: 1 },
	ArrowLeft: { w: -1 },
	ArrowDown: { h: 1 },
	ArrowUp: { h: -1 },
};

/** A tile's corner while arranging: dragged, or from the keyboard, it resizes the tile. */
export function TileCorner({
	arranging,
	id,
	name,
}: {
	arranging: Arranging;
	id: number;
	name: string;
}) {
	const { tiles, change } = arranging;
	const focus = `${id}:resize`;
	const said = (next: Placed[]) => `${name} is now ${sizeOf(next, id)}.`;
	const { onKeyDownWhileHeld, ...pointer } = usePointerDrag(
		arranging,
		id,
		(drag, dx, dy) => {
			const { box, measured } = drag;
			const bottom = nearestLine(measured.rows, lineTop(measured.rows, box.y + box.h) + dy);
			return resizeTile(drag.tiles, id, {
				w: box.w + Math.round(dx / measured.step),
				h: bottom - box.y,
			});
		},
		said,
		focus,
	);
	return (
		<ResizeHandle
			name={focus}
			label={`Resize ${name}: drag it, or use the arrow keys`}
			onKeyDown={(event) => {
				if (onKeyDownWhileHeld(event)) return;
				const by = RESIZES[event.key];
				const box = boxOf(tiles, id);
				if (!by || !box) return;
				event.preventDefault();
				const next = resizeTile(tiles, id, { w: box.w + (by.w ?? 0), h: box.h + (by.h ?? 0) });
				if (!same(next, tiles)) change(next, said(next), focus);
			}}
			{...pointer}
		/>
	);
}

/** A tile's width and height while arranging. */
export function SizeChoice({
	arranging,
	id,
	name,
}: {
	arranging: Arranging;
	id: number;
	name: string;
}) {
	const { tiles, change } = arranging;
	const box = boxOf(tiles, id);
	if (!box) return null;
	// Kumo's tabs take no name of their own: each group is named around them.
	return (
		<Row gap="s" alignItems="center" flexWrap>
			<ChoiceGroup label={`${name}'s width`}>
				<Segmented
					label={`${name}'s width`}
					value={String(box.w)}
					options={WIDTHS}
					onChange={(w) => {
						const next = resizeTile(tiles, id, { w: Number(w) });
						const size = WIDTHS.find((one) => one.value === w)?.label.toLowerCase();
						change(next, `${name} is now ${size}: ${whereIs(next, id)}.`);
					}}
				/>
			</ChoiceGroup>
			<ChoiceGroup label={`${name}'s height`}>
				<Segmented
					label={`${name}'s height`}
					value={String(box.h)}
					options={HEIGHTS}
					onChange={(h) => {
						const next = resizeTile(tiles, id, { h: Number(h) });
						const size = HEIGHTS.find((one) => one.value === h)?.label.toLowerCase();
						change(next, `${name} is now ${size}.`);
					}}
				/>
			</ChoiceGroup>
		</Row>
	);
}
