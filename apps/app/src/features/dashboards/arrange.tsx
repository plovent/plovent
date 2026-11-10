/**
 * A dashboard's tiles arranged by hand (`layout.ts`): each moved up, down,
 * left or right by its buttons or, from its handle, by the arrow keys, or
 * dragged onto another's place; made small, medium or large, and short,
 * medium or tall; then saved, every tile whose box changed in one `PATCH`.
 * What moved is said to a screen reader, and the focus stays on the button
 * that moved it.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { ArrowDownIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation } from "@tanstack/react-query";
import { type DragEvent, useEffect, useRef, useState } from "react";

import { Card } from "../../components/cards.tsx";
import { Segmented } from "../../components/shell.tsx";
import { Announce, ChoiceGroup, DragHandle } from "../../components/tile-grid.tsx";
import { changeDashboard, type SavedDashboard } from "../../lib/api.ts";
import { useProject } from "../../lib/search.ts";
import { changeKey, useRefresh } from "./changed.tsx";
import {
	canMove,
	type Direction,
	HEIGHTS,
	layoutChanges,
	move,
	moveTo,
	pack,
	resize,
	type Sized,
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

/** Where a tile is, said: its row and its first column. */
function whereIs(tiles: readonly Sized[], id: number) {
	const boxes = pack(tiles);
	const box = boxes.find((one) => one.id === id)?.box;
	if (!box) return "";
	const row = [...new Set(boxes.map((one) => one.box.y))].indexOf(box.y) + 1;
	return `row ${row}, column ${box.x + 1} of 12`;
}

export interface Arranging {
	tiles: Sized[];
	/** A move or a resize, said aloud, the focus kept on `focus`. */
	change: (tiles: Sized[], said: string, focus?: string) => void;
	dragging: number | null;
	setDragging: (id: number | null) => void;
}

/** The arrangement being made: the tiles, what was last said, and where the focus goes back to. */
export function useArranging(start: () => Sized[]) {
	const [tiles, setTiles] = useState<Sized[] | null>(null);
	const [said, setSaid] = useState("");
	const [focus, setFocus] = useState<string | null>(null);
	const [dragging, setDragging] = useState<number | null>(null);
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
		dragging,
		setDragging,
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
			setDragging(null);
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
	tiles: readonly Sized[];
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
					Move a tile with its arrows, or with the arrow keys from its handle, or drag it by its
					handle onto another&apos;s place; size it small, medium or large, and short to tall.
					Nothing is saved until you save.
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
	const { tiles, change, setDragging } = arranging;
	const go = (direction: Direction, focus: string) => {
		if (!canMove(tiles, id, direction)) return;
		const next = move(tiles, id, direction);
		change(next, `${name} moved ${direction}: ${whereIs(next, id)}.`, focus);
	};
	return (
		<Row gap="2xs" alignItems="center">
			<DragHandle
				name={`${id}:handle`}
				label={`Move ${name}: drag it, or use the arrow keys`}
				onKeyDown={(event) => {
					const direction = ARROWS[event.key];
					if (!direction) return;
					event.preventDefault();
					go(direction, `${id}:handle`);
				}}
				onDragStart={(event) => {
					event.dataTransfer.effectAllowed = "move";
					event.dataTransfer.setData("text/plain", String(id));
					const tile = event.currentTarget.closest<HTMLElement>("[data-tile]");
					if (tile) event.dataTransfer.setDragImage(tile, 24, 24);
					setDragging(id);
				}}
				onDragEnd={() => setDragging(null)}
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
					disabled={!canMove(tiles, id, direction)}
					onClick={() => go(direction, `${id}:${direction}`)}
				/>
			))}
		</Row>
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
	const tile = tiles.find((one) => one.id === id);
	if (!tile) return null;
	// Kumo's tabs take no name of their own: each group is named around them.
	return (
		<Row gap="s" alignItems="center" flexWrap>
			<ChoiceGroup label={`${name}'s width`}>
				<Segmented
					label={`${name}'s width`}
					value={String(tile.w)}
					options={WIDTHS}
					onChange={(w) => {
						const next = resize(tiles, id, { w: Number(w) });
						const size = WIDTHS.find((one) => one.value === w)?.label.toLowerCase();
						change(next, `${name} is now ${size}: ${whereIs(next, id)}.`);
					}}
				/>
			</ChoiceGroup>
			<ChoiceGroup label={`${name}'s height`}>
				<Segmented
					label={`${name}'s height`}
					value={String(tile.h)}
					options={HEIGHTS}
					onChange={(h) => {
						const next = resize(tiles, id, { h: Number(h) });
						const size = HEIGHTS.find((one) => one.value === h)?.label.toLowerCase();
						change(next, `${name} is now ${size}.`);
					}}
				/>
			</ChoiceGroup>
		</Row>
	);
}

/** A tile's place as a drop target while arranging: a tile dragged onto it takes its place. */
export function dropTarget(arranging: Arranging | null, id: number, name: string) {
	if (!arranging) return {};
	const { tiles, change, dragging, setDragging } = arranging;
	return {
		onDragOver: (event: DragEvent) => {
			if (dragging === null || dragging === id) return;
			event.preventDefault();
			event.dataTransfer.dropEffect = "move";
		},
		onDrop: (event: DragEvent) => {
			event.preventDefault();
			const from = dragging ?? Number(event.dataTransfer.getData("text/plain"));
			setDragging(null);
			if (!Number.isInteger(from) || from === id) return;
			const next = moveTo(tiles, from, id);
			change(next, `Moved to ${name}'s place: ${whereIs(next, from)}.`, `${from}:handle`);
		},
	};
}
