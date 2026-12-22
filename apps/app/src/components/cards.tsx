import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { ArrowDownRightIcon, ArrowUpRightIcon } from "@phosphor-icons/react";
import { cx } from "@plovent/ui";
import type { CSSProperties, ReactNode } from "react";

import { formatPercent } from "../lib/format.ts";

/** A card on the page's grid, its title row above what it shows. Wide takes both columns. */
export function Card({
	title,
	aside,
	wide,
	stale,
	children,
}: {
	title: ReactNode;
	aside?: ReactNode;
	wide?: boolean;
	/** A newer answer is on its way: what's shown dims until it lands. */
	stale?: boolean;
	children: ReactNode;
}) {
	return (
		<LayerCard className={cx("flex min-w-0 flex-col", wide && "col-span-full")}>
			<LayerCard.Secondary className="flex min-h-9 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
				<span>{title}</span>
				{aside}
			</LayerCard.Secondary>
			{/* As tall as the card beside it, so a short one has no hollow foot. */}
			<LayerCard.Primary className="grow">
				<div className={cx("stale-fade", stale && "is-stale")}>{children}</div>
			</LayerCard.Primary>
		</LayerCard>
	);
}

/** The KPIs, side by side, wrapping to two a row and then one. */
export function KpiRow({ stale, children }: { stale?: boolean; children: ReactNode }) {
	return (
		<div className={cx("stale-fade col-span-full grid grid-cols-kpis gap-4", stale && "is-stale")}>
			{children}
		</div>
	);
}

/**
 * A headline figure: what it counts, the figure, and how it moved from the
 * period before, green where the move is good and red where it's bad.
 */
export function Kpi({
	label,
	value,
	change,
	increaseIsBad,
	against,
	note,
	selected,
	onSelect,
}: {
	label: string;
	value: ReactNode;
	/** What the number is, where its label can't say: where it came from, what it leaves in. */
	note?: { text: string; title?: string };
	/** Whether the chart below shows it, where it can. */
	selected?: boolean;
	/** Charts it, where it can be charted: the card is then a button. */
	onSelect?: () => void;
	/** Percent change from the period before; null where there's nothing to compare; left out, unsaid. */
	change?: number | null;
	increaseIsBad?: boolean;
	/** What the change is against, for a screen reader and a tooltip. */
	against?: string;
}) {
	const good = change != null && change !== 0 && change > 0 !== Boolean(increaseIsBad);
	const Arrow = change != null && change < 0 ? ArrowDownRightIcon : ArrowUpRightIcon;
	const card = (
		// As tall as the one beside it, as a card is.
		<LayerCard className="flex h-full flex-col">
			<LayerCard.Primary className="flex grow flex-col gap-1.5">
				<span className="text-sm text-kumo-subtle">{label}</span>
				<span className="text-2xl font-semibold tabular-nums text-kumo-strong">{value}</span>
				{change !== undefined && (
					<span
						className={cx(
							"inline-flex items-center gap-1 text-sm tabular-nums",
							change === null || change === 0
								? "text-kumo-subtle"
								: good
									? "text-kumo-success"
									: "text-kumo-danger",
						)}
						title={`Against ${against}`}
					>
						{change === null ? (
							"–"
						) : (
							<>
								{change !== 0 && <Arrow size={14} weight="bold" aria-hidden />}
								{formatPercent(Math.abs(change))}
								<span className="sr-only"> against {against}</span>
							</>
						)}
					</span>
				)}
				{note && (
					<span className="text-sm text-kumo-subtle" title={note.title}>
						{note.text}
					</span>
				)}
			</LayerCard.Primary>
		</LayerCard>
	);
	if (!onSelect) return card;
	return (
		<button
			type="button"
			aria-pressed={selected}
			aria-label={`Chart ${label}`}
			onClick={onSelect}
			className={cx(
				"cursor-pointer rounded-lg text-start transition-transform duration-150 ease-out active:scale-95",
				selected && "outline-2 outline-kumo-brand",
			)}
		>
			{card}
		</button>
	);
}

/** Tabs that pick what a card breaks down by. */
export function CardTabs<T extends string>({
	tabs,
	value,
	onChange,
}: {
	tabs: ReadonlyArray<{ value: T; label: string }>;
	value: T;
	onChange: (value: T) => void;
}) {
	return (
		<Tabs
			variant="underline"
			size="sm"
			value={value}
			onValueChange={(next) => onChange(next as T)}
			tabs={tabs.map((tab) => ({ value: tab.value, label: tab.label }))}
		/>
	);
}

export interface BreakdownRow {
	key: string;
	label: ReactNode;
	/** Its share of the card's first figure, 0 to 1, drawn behind it. */
	fill: number;
	value: string;
	/** Opens what's behind the row, where there's more to it: the row is then a button. */
	onPick?: () => void;
	/** What opening it shows, on hover. */
	pickLabel?: string;
}

/** A ranked list: each row's label over a bar of its share, its figure at the end. */
export function BreakdownList({ head, rows }: { head: [string, string]; rows: BreakdownRow[] }) {
	return (
		<div className="flex flex-col gap-0.5 text-sm">
			<div className="flex justify-between px-2 pb-1 text-xs text-kumo-subtle">
				<span>{head[0]}</span>
				<span>{head[1]}</span>
			</div>
			<ol className="flex flex-col gap-0.5">
				{rows.map((row) => {
					const inner = (
						<>
							<span className="relative min-w-0 truncate text-kumo-default">{row.label}</span>
							<span className="relative tabular-nums text-kumo-strong">{row.value}</span>
						</>
					);
					return (
						<li
							key={row.key}
							className={cx(
								"breakdown-row relative flex min-w-0",
								!row.onPick && "items-center justify-between gap-3 px-2 py-1.5",
							)}
							style={{ "--fill": row.fill } as CSSProperties}
						>
							{row.onPick ? (
								<button
									type="button"
									onClick={row.onPick}
									title={row.pickLabel}
									className="relative flex w-full min-w-0 cursor-pointer items-center justify-between gap-3 rounded-corner px-2 py-1.5 text-start transition-transform duration-160 ease-out hover:underline focus-visible:outline-2 focus-visible:outline-kumo-brand active:scale-97 motion-reduce:transition-none motion-reduce:active:scale-100"
								>
									{inner}
								</button>
							) : (
								inner
							)}
						</li>
					);
				})}
			</ol>
		</div>
	);
}

/** Facts about one thing, two a row: each its label over its value. `prose` facts are sentences, one a row on a phone. */
export function Facts({
	facts,
	prose = false,
}: {
	facts: ReadonlyArray<{ label: string; value: ReactNode }>;
	prose?: boolean;
}) {
	return (
		<dl className={cx("grid grid-cols-2 gap-x-4 gap-y-3 text-sm", prose && "max-md:grid-cols-1")}>
			{facts.map((fact) => (
				<div key={fact.label} className="flex min-w-0 flex-col gap-0.5">
					<dt className="text-kumo-subtle">{fact.label}</dt>
					<dd className="min-w-0 break-words text-kumo-default">{fact.value}</dd>
				</div>
			))}
		</dl>
	);
}

/**
 * A card's headline figures, small, four a row and two on a phone: each its
 * label, the figure, and its move from the days before, green where it's
 * for the better.
 */
export function Figures({
	figures,
	against,
}: {
	figures: ReadonlyArray<{
		key: string;
		label: string;
		value: ReactNode;
		/** Percent change from the days before; null where there's nothing to compare; left out, unsaid. */
		change?: number | null;
		increaseIsBad?: boolean;
	}>;
	/** What the change is against, for a screen reader and a tooltip. */
	against: string;
}) {
	return (
		<dl className="grid grid-cols-4 gap-3 max-sm:grid-cols-2">
			{figures.map((figure) => {
				const good =
					figure.change != null &&
					figure.change !== 0 &&
					figure.change > 0 !== Boolean(figure.increaseIsBad);
				return (
					<div key={figure.key} className="flex min-w-0 flex-col gap-0.5">
						<dt className="text-xs text-kumo-subtle">{figure.label}</dt>
						<dd className="text-lg font-semibold tabular-nums text-kumo-strong">{figure.value}</dd>
						{figure.change !== undefined && (
							<dd
								className={cx(
									"text-xs tabular-nums",
									figure.change === null || figure.change === 0
										? "text-kumo-subtle"
										: good
											? "text-kumo-success"
											: "text-kumo-danger",
								)}
								title={`Against ${against}`}
							>
								{figure.change === null
									? "–"
									: `${figure.change > 0 ? "+" : ""}${formatPercent(figure.change)}`}
								<span className="sr-only"> against {against}</span>
							</dd>
						)}
					</div>
				);
			})}
		</dl>
	);
}

/** Two of a card's parts side by side, one above the other on a narrow screen. */
export function Pair({ children }: { children: ReactNode }) {
	return <div className="grid min-w-0 grid-cols-2 gap-4 max-md:grid-cols-1">{children}</div>;
}

/** A value set in the monospace face: a path, an id. */
export function Mono({ children }: { children: ReactNode }) {
	return <span className="font-mono text-xs">{children}</span>;
}
