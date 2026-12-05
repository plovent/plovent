/**
 * Monthly prices side by side: a row a product, its name and what the price
 * is for, a bar drawn to scale against the dearest priced row, and the figure.
 * A range draws its low end solid and the rest of the way to its high end
 * washed. A row with no list price draws an empty dashed track and says so.
 */

import type { CSSProperties, ReactNode } from "react";

import { cx } from "@plovent/ui";
import { Morph } from "./morph.tsx";

export interface PriceRow {
	name: string;
	/** What the figure is for, under the name. */
	note: string;
	/** What it lacks, or charges on top: each said with a cross, in the theme's bad colour. */
	lacks?: readonly string[];
	/** A second figure and when it applies, said plainly under the note: "$30 if visitors are identified". */
	also?: { figure: string; when: string };
	/** USD a month: a figure, a range, or null where only a sale sets one. */
	usd: number | { low: number; high: number } | null;
	/** Said in place of a figure when there is none: "Quote". */
	none?: string;
	/** The row the comparison is about: the accent, and a larger figure. */
	hero?: boolean;
	/** A figure that isn't a price yet: marked "est." and its bar drawn dashed. */
	estimate?: boolean;
	/** The product's mark, before its name; `null` keeps its place empty, so names line up. */
	logo?: ReactNode;
	/** A lockup, mark and name together, shown in place of the name (which a screen reader still hears). */
	wordmark?: ReactNode;
	/** Shown before the figure, quieter: "from" where the price is a floor. */
	prefix?: string;
	/** Where its own prices are: its pricing page or calculator. The name links there. */
	href?: string;
	/** Said when the name's link is followed. */
	onVisit?: (link: HTMLAnchorElement) => void;
}

/** Whole dollars from $100, and below it cents where there are any. */
export const formatUsd = (usd: number, whole = usd >= 100 || Number.isInteger(usd)) =>
	`$${usd.toLocaleString("en-US", {
		minimumFractionDigits: whole ? 0 : 2,
		maximumFractionDigits: whole ? 0 : 2,
	})}`;

const figure = (usd: PriceRow["usd"]) => {
	if (usd === null) return null;
	if (typeof usd === "number") return formatUsd(usd);
	if (usd.low === usd.high) return formatUsd(usd.high);
	// Both ends alike: cents on both or on neither.
	const whole = usd.high >= 100;
	return `${formatUsd(usd.low, whole)}–${formatUsd(usd.high, whole)}`;
};

const high = (usd: PriceRow["usd"]) =>
	usd === null ? 0 : typeof usd === "number" ? usd : usd.high;
const low = (usd: PriceRow["usd"]) => (usd === null ? 0 : typeof usd === "number" ? usd : usd.low);

/** The dearest figure among `rows`: the length every bar is drawn against. */
export const dearest = (rows: readonly PriceRow[]) =>
	Math.max(0, ...rows.map((row) => high(row.usd)));

export function PriceBars({
	rows,
	per,
	scale,
}: {
	rows: readonly PriceRow[];
	/** What each figure is for, after it, quieter: "/mo". */
	per: string;
	/** The figure a full bar stands for, where several lists share one scale; theirs by default. */
	scale?: number;
}): ReactNode {
	const max = scale ?? dearest(rows);
	const share = (usd: number) => (max > 0 ? usd / max : 0);
	return (
		<div className="grid gap-space-xl">
			<ul className="m-0 grid list-none gap-space-xl p-0">
				{rows.map((row) => {
					const priced = figure(row.usd);
					const text = priced && row.estimate ? `est. ${priced}` : priced;
					return (
						<li key={row.name} className="price-row">
							<div className="grid min-w-0 gap-space-2xs">
								<span
									className={cx(
										"flex items-center gap-2 font-medium",
										row.hero ? "text-body text-accent-ink" : "text-body text-ink",
									)}
								>
									{row.logo !== undefined && (
										<span
											className="flex size-5 flex-none items-center justify-center"
											aria-hidden="true"
										>
											{row.logo}
										</span>
									)}
									{row.href ? (
										<a
											className="price-link inline-flex items-center"
											href={row.href}
											target="_blank"
											rel="noopener"
											data-plovent-no-autocapture={row.onVisit !== undefined || undefined}
											onClick={(event) => row.onVisit?.(event.currentTarget)}
										>
											{row.wordmark ?? row.name}
											<span className="sr-only">
												{row.wordmark ? row.name : ""} (its pricing, in a new tab)
											</span>
										</a>
									) : (
										(row.wordmark ?? row.name)
									)}
								</span>
								{row.note && <span className="text-small text-pretty text-muted">{row.note}</span>}
								{row.also && (
									<span className="text-small text-pretty text-muted">
										<span className="font-medium text-ink tabular-nums">{row.also.figure}</span>{" "}
										{row.also.when}
									</span>
								)}
								{row.lacks && row.lacks.length > 0 && (
									<ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0 text-small text-bad">
										{row.lacks.map((lack) => (
											<li key={lack} className="inline-flex items-center gap-1">
												<svg className="size-3 flex-none" viewBox="0 0 12 12" aria-hidden="true">
													<path
														d="M3 3l6 6M9 3l-6 6"
														stroke="currentColor"
														strokeWidth="1.6"
														strokeLinecap="round"
													/>
												</svg>
												{lack}
											</li>
										))}
									</ul>
								)}
							</div>
							<div
								className={cx(
									"price-track",
									(row.usd === null || row.estimate) && "price-track-none",
								)}
								aria-hidden="true"
							>
								{row.usd !== null && (
									<>
										<span
											className={cx("price-fill", row.hero ? "bg-accent-wash" : "bg-line-strong")}
											style={{ "--w": share(high(row.usd)) } as CSSProperties}
										/>
										<span
											className={cx("price-fill", row.hero ? "bg-accent" : "bg-muted")}
											style={{ "--w": share(low(row.usd)) } as CSSProperties}
										/>
									</>
								)}
							</div>
							<span
								className={cx(
									"price-figure tabular-nums",
									row.hero
										? "font-display text-count font-semibold text-accent-ink"
										: text === null
											? "text-small text-muted"
											: "text-body font-medium text-strong",
								)}
							>
								{text !== null && row.prefix && (
									<span className="text-small font-normal text-muted">{row.prefix} </span>
								)}
								<Morph value={text ?? row.none ?? "Quote"} />
								{text !== null && <span className="text-small font-normal text-muted">{per}</span>}
							</span>
						</li>
					);
				})}
			</ul>
		</div>
	);
}
