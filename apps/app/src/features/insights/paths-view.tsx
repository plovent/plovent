/**
 * Paths' answer drawn (API.md §5.11), as columns rather than a Sankey's
 * ribbons: each step's commonest places, as bars of everyone who reached
 * step 1, the rest as one "other", and those who stopped there; then the
 * commonest moves from one step to the next.
 */

import { Stack, Text } from "@plovent/ui";

import { Mono } from "../../components/cards.tsx";
import { type PathColumn, PathColumns, PathMoves } from "../../components/path-columns.tsx";
import { Nothing } from "../../components/states.tsx";
import type { AnswerTo } from "../../lib/api.ts";
import { itemLabel, movesOf, type PathsQuestion, peopleAt } from "./paths.ts";

export function PathsView({
	data,
	compact = false,
}: {
	data: AnswerTo<PathsQuestion>;
	/** On a dashboard's tile: the steps alone. */
	compact?: boolean;
}) {
	const steps = data.results?.steps ?? [];
	const first = steps[0] ? peopleAt(steps[0]) : 0;
	if (first === 0) {
		return (
			<Nothing
				title="No paths taken"
				description="No one's events made a path in this range. Pick another start, or a longer range."
			/>
		);
	}
	const moves = movesOf(data.results?.edges ?? []);
	const columns: PathColumn[] = steps.map((step) => ({
		step: step.step,
		people: peopleAt(step),
		places: [
			...step.rows.map((row) => ({
				key: `${row.item.event}:${row.item.label}`,
				label: <Mono>{itemLabel(row.item)}</Mono>,
				title:
					row.item.label === null ? row.item.event : `${row.item.event}: ${itemLabel(row.item)}`,
				count: row.count,
				fill: row.count / first,
			})),
			...(step.other_count > 0
				? [
						{
							key: "other",
							label: <Text tone="muted">Other</Text>,
							count: step.other_count,
							fill: step.other_count / first,
						},
					]
				: []),
			...(step.drop_off_count > 0
				? [
						{
							key: "stopped",
							label: <Text tone="muted">Stopped here</Text>,
							count: step.drop_off_count,
							fill: 0,
						},
					]
				: []),
		],
	}));
	return (
		<Stack gap="l">
			<PathColumns columns={columns} />
			{!compact && moves.length > 0 && (
				<PathMoves
					moves={moves.map((edge) => ({
						key: `${edge.step}:${JSON.stringify(edge.source)}:${JSON.stringify(edge.target)}`,
						step: edge.step,
						from: <Mono>{itemLabel(edge.source)}</Mono>,
						to: <Mono>{itemLabel(edge.target)}</Mono>,
						count: edge.count,
					}))}
				/>
			)}
		</Stack>
	);
}
