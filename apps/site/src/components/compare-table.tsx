import { Fragment } from "react";

import { cx } from "@plovent/ui";

export type Mark = "yes" | "partial" | "no" | "paid" | "soon";

export interface CompareRow<Column extends string> {
	readonly group: string;
	readonly feature: string;
	readonly cells: Readonly<Record<Column, { readonly mark: Mark; readonly text?: string }>>;
	readonly note?: string;
}

/** What each mark says to a screen reader, and in the key. */
const SAID: Record<Mark, string> = {
	yes: "Yes",
	partial: "Partly",
	no: "Not listed",
	paid: "Paid",
	soon: "Not decided yet",
};

/** A mark: a tick, a half-filled circle, a dash, a coin, or a dotted circle for what isn't decided. */
function MarkIcon({ mark }: { mark: Mark }) {
	return (
		<svg
			className={cx(
				"mt-0.5 size-4 flex-none",
				mark === "yes" && "text-good",
				mark === "partial" && "text-warn",
				mark === "no" && "text-muted",
				mark === "paid" && "text-prop",
				mark === "soon" && "text-muted",
			)}
			viewBox="0 0 16 16"
			aria-hidden="true"
		>
			{mark === "yes" && (
				<path
					d="M3.5 8.5 6.5 11.5 12.5 4.5"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.8"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
			)}
			{mark === "partial" && (
				<>
					<circle cx="8" cy="8" r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
					<path d="M8 2.75a5.25 5.25 0 0 1 0 10.5Z" fill="currentColor" />
				</>
			)}
			{mark === "no" && (
				<path d="M4.5 8h7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
			)}
			{mark === "soon" && (
				<circle
					cx="8"
					cy="8"
					r="5.25"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.5"
					strokeDasharray="1.6 2.1"
				/>
			)}
			{mark === "paid" && (
				<>
					<circle cx="8" cy="8" r="5.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
					<path
						d="M9.6 6.2C9.3 5.6 8.7 5.3 8 5.3c-.9 0-1.6.5-1.6 1.2 0 1.6 3.3.9 3.3 2.6 0 .7-.7 1.3-1.7 1.3-.8 0-1.4-.4-1.7-1M8 4.4v.9M8 10.4v1"
						fill="none"
						stroke="currentColor"
						strokeWidth="1.2"
						strokeLinecap="round"
					/>
				</>
			)}
		</svg>
	);
}

/**
 * A feature table: products across the top, features down the side, grouped.
 * The first column is ours, and stands out. On a narrow screen it scrolls
 * sideways inside its own frame, the feature names staying put, and the frame
 * takes the keyboard's focus so it can be scrolled without a pointer.
 */
export function CompareTable<Column extends string>({
	caption,
	columns,
	rows,
	ours,
	soon,
}: {
	caption: string;
	columns: readonly Column[];
	rows: ReadonlyArray<CompareRow<Column>>;
	/** The columns to set apart. */
	ours: readonly Column[];
	/** The columns for what is not offered yet, which say so under their name. */
	soon?: readonly Column[];
}) {
	const groups = [...new Set(rows.map((row) => row.group))];
	return (
		<section
			className="compare-scroll overflow-x-auto rounded-corner border border-dashed border-line-strong"
			// oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region must take focus to be scrolled by keyboard
			tabIndex={0}
			aria-label={caption}
		>
			<table className="compare w-full border-collapse text-small">
				<caption className="sr-only">{caption}</caption>
				<thead>
					<tr>
						<th scope="col" className="compare-corner">
							<span className="sr-only">Feature</span>
						</th>
						{columns.map((column) => (
							<th
								key={column}
								scope="col"
								className={cx(
									"compare-head font-display text-body font-medium tracking-head",
									ours.includes(column) ? "compare-ours text-accent-ink" : "text-strong",
								)}
							>
								{column}
								{soon?.includes(column) && (
									<span className="block font-sans text-small font-normal tracking-normal text-muted">
										Coming soon
									</span>
								)}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{groups.map((group) => (
						<Fragment key={group}>
							<tr>
								<th
									scope="colgroup"
									colSpan={columns.length + 1}
									className="compare-group font-mono text-label font-medium uppercase tracking-label text-muted"
								>
									{group}
								</th>
							</tr>
							{rows
								.filter((row) => row.group === group)
								.map((row) => (
									<tr key={row.feature}>
										<th scope="row" className="compare-feature font-normal text-ink">
											{row.feature}
										</th>
										{columns.map((column) => {
											const cell = row.cells[column];
											return (
												<td
													key={column}
													className={cx("compare-cell", ours.includes(column) && "compare-ours")}
												>
													<span className="inline-flex items-start gap-2">
														<MarkIcon mark={cell.mark} />
														<span className={cell.text ? "text-ink" : "sr-only"}>
															{cell.text ?? SAID[cell.mark]}
														</span>
														{cell.text && <span className="sr-only">({SAID[cell.mark]})</span>}
													</span>
												</td>
											);
										})}
									</tr>
								))}
						</Fragment>
					))}
				</tbody>
			</table>
		</section>
	);
}

/** The marks, explained once, under the table. */
export function CompareKey() {
	return (
		<ul className="m-0 flex list-none flex-wrap gap-x-6 gap-y-2 p-0 text-label text-muted">
			{(Object.keys(SAID) as Mark[]).map((mark) => (
				<li key={mark} className="inline-flex items-center gap-2">
					<MarkIcon mark={mark} />
					{mark === "paid"
						? "Paid add-on or plan"
						: mark === "no"
							? "Not on the product's pricing or docs pages"
							: mark === "soon"
								? "Coming, not decided yet"
								: SAID[mark]}
				</li>
			))}
		</ul>
	);
}
