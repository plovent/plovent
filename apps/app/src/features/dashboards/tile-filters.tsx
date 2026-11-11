/**
 * A tile's own filters (API.md §5.28, `filters_overrides`): laid over the
 * dashboard's for that tile alone, its window, breakdown, interval and test
 * accounts winning and its property filters added to the dashboard's. Edited
 * in a dialog with the dashboard's form, saved by the dashboard's `PATCH`
 * (`tiles`), said on the tile in a few words, and cleared (`null`) once
 * confirmed in place.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { changeDashboard, isApprovalAsked, type SavedDashboard } from "../../lib/api.ts";
import { useProject } from "../../lib/search.ts";
import { Approval } from "../errors/issue-actions.tsx";
import { useRefresh } from "./changed.tsx";
import { FiltersForm } from "./filters-bar.tsx";
import { tileNote } from "./filters.ts";

type Tile = SavedDashboard["tiles"][number];

/** Whether a tile has filters of its own. */
export const hasOwnFilters = (tile: Tile) => Object.keys(tile.filters_overrides).length > 0;

/** What a tile's own filters are, said under its title: "Last 7 days · this tile". */
export function TileFiltersNote({ tile }: { tile: Tile }) {
	const note = tileNote(tile.filters_overrides);
	if (!note) return null;
	return (
		<Text variant="small" tone="muted" wrap="pretty">
			{note}
		</Text>
	);
}

export function TileFilters({
	dashboard,
	tile,
	name,
	open,
	onOpenChange,
}: {
	dashboard: number;
	tile: Tile;
	name: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const project = useProject();
	const send = (filters: Record<string, unknown>) =>
		changeDashboard(project.id, dashboard, {
			tiles: [{ id: tile.id, filters_overrides: Object.keys(filters).length > 0 ? filters : null }],
		});
	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			<Dialog size="xl">
				<Stack gap="l" padding="xl">
					<Dialog.Title>Filters for {name}</Dialog.Title>
					<Dialog.Description>
						Laid over the dashboard&apos;s for this tile alone: its window, breakdown, interval and
						test accounts win, and its property filters are added to the dashboard&apos;s.
					</Dialog.Description>
					{open && (
						<FiltersForm
							saved={tile.filters_overrides}
							layer="tile"
							send={send}
							onDone={() => onOpenChange(false)}
							more={
								hasOwnFilters(tile) && (
									<Clear dashboard={dashboard} tile={tile.id} onDone={() => onOpenChange(false)} />
								)
							}
						/>
					)}
				</Stack>
			</Dialog>
		</Dialog.Root>
	);
}

/** The tile's own filters taken off, once asked again in place. */
function Clear({
	dashboard,
	tile,
	onDone,
}: {
	dashboard: number;
	tile: number;
	onDone: () => void;
}) {
	const project = useProject();
	const refresh = useRefresh();
	const [asking, setAsking] = useState(false);
	const clear = useMutation({
		mutationFn: () =>
			changeDashboard(project.id, dashboard, { tiles: [{ id: tile, filters_overrides: null }] }),
		onSuccess: async (answer) => {
			await refresh();
			if (!isApprovalAsked(answer)) onDone();
		},
	});
	if (!asking) {
		return (
			<Button size="sm" variant="ghost" onClick={() => setAsking(true)}>
				Clear this tile&apos;s filters
			</Button>
		);
	}
	return (
		<Row gap="xs" alignItems="center" flexWrap>
			<Text variant="small">
				Clear them? The tile then answers with the dashboard&apos;s filters alone.
			</Text>
			<Button size="sm" variant="ghost" disabled={clear.isPending} onClick={() => setAsking(false)}>
				Keep them
			</Button>
			<Button
				size="sm"
				variant="destructive"
				loading={clear.isPending}
				onClick={() => clear.mutate()}
			>
				Clear them
			</Button>
			{isApprovalAsked(clear.data) && <Approval asked={clear.data} />}
			{clear.error && (
				<Banner variant="error" title="Not cleared" description={clear.error.message} />
			)}
		</Row>
	);
}
