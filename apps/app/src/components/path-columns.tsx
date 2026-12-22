import { Table } from "@cloudflare/kumo/components/table";
import { ArrowRightIcon } from "@phosphor-icons/react";
import { cx } from "@plovent/ui";
import type { CSSProperties, ReactNode } from "react";

import { formatCount } from "../lib/format.ts";

export interface PathPlace {
	key: string;
	label: ReactNode;
	/** Said in full on hover: a long path is cut short on screen. */
	title?: string;
	count: number;
	/** Opens the paths from it, where it's a place to start from. */
	onPick?: () => void;
	/** Its share of those at the first step, 0 to 1, drawn behind it. */
	fill: number;
}

export interface PathColumn {
	step: number;
	people: number;
	places: readonly PathPlace[];
}

/**
 * Paths as columns, one a step, side by side and scrolling sideways past
 * the page's width: each step's places as bars of everyone at the first,
 * its count at the end.
 */
export function PathColumns({ columns }: { columns: readonly PathColumn[] }) {
	return (
		<ol className="grid auto-cols-path grid-flow-col gap-3 overflow-x-auto pb-2">
			{columns.map((column) => (
				<li key={column.step} className="flex min-w-0 flex-col gap-1.5">
					<div className="flex items-baseline justify-between gap-2 px-2 text-xs text-kumo-subtle">
						<span>Step {column.step}</span>
						<span className="tabular-nums">{formatCount(column.people)}</span>
					</div>
					<ol className="flex flex-col gap-0.5 text-sm">
						{column.places.map((place) => (
							<li
								key={place.key}
								className={cx(
									"breakdown-row relative flex min-w-0",
									!place.onPick && "items-center justify-between gap-3 px-2 py-1.5",
								)}
								style={{ "--fill": place.fill } as CSSProperties}
								title={place.title}
							>
								{place.onPick ? (
									<button
										type="button"
										onClick={place.onPick}
										className="relative flex w-full min-w-0 cursor-pointer items-center justify-between gap-3 rounded-corner px-2 py-1.5 text-start transition-transform duration-160 ease-out hover:underline focus-visible:outline-2 focus-visible:outline-kumo-brand active:scale-97 motion-reduce:transition-none motion-reduce:active:scale-100"
									>
										<PlaceCells place={place} />
									</button>
								) : (
									<PlaceCells place={place} />
								)}
							</li>
						))}
					</ol>
				</li>
			))}
		</ol>
	);
}

function PlaceCells({ place }: { place: PathPlace }) {
	return (
		<>
			<span className="relative min-w-0 truncate text-kumo-default">{place.label}</span>
			<span className="relative tabular-nums text-kumo-strong">{formatCount(place.count)}</span>
		</>
	);
}

export interface PathMove {
	key: string;
	step: number;
	from: ReactNode;
	to: ReactNode;
	count: number;
}

/** The commonest moves from one step to the next, most people first. */
export function PathMoves({ moves }: { moves: readonly PathMove[] }) {
	return (
		<Table>
			<Table.Header>
				<Table.Row>
					<Table.Head>Step</Table.Head>
					<Table.Head>Commonest moves</Table.Head>
					<Table.Head>
						<span className="block text-end">People</span>
					</Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{moves.map((move) => (
					<Table.Row key={move.key}>
						<Table.Cell className="whitespace-nowrap tabular-nums">
							{move.step} to {move.step + 1}
						</Table.Cell>
						<Table.Cell className="max-w-0 w-2/3">
							<span className="flex min-w-0 items-center gap-2">
								<span className="truncate">{move.from}</span>
								<ArrowRightIcon className="shrink-0 text-kumo-subtle" aria-label="then" />
								<span className="truncate">{move.to}</span>
							</span>
						</Table.Cell>
						<Table.Cell className="text-end tabular-nums">{formatCount(move.count)}</Table.Cell>
					</Table.Row>
				))}
			</Table.Body>
		</Table>
	);
}
