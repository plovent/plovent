/**
 * The flags stop's pieces: the rollout's rungs, who gets what out of a hundred
 * visitors, each variant's page in miniature, the results' intervals and the
 * guardrail's line, and the record of changes. The stop's state is the panel's
 * (features/landing/tour/panels/flags.tsx); these only draw it.
 */

import type { ReactNode } from "react";

import { cx } from "@plovent/ui";
import { riseIn } from "../morph.tsx";

/** The stop's cards: one column, or the rollout beside the results from a laptop's width. */
export function FlagsGrid({ children }: { children: ReactNode }) {
	return <div className="grid min-w-0 grid-cols-1 gap-3 p-3 sm:p-4 lg:grid-cols-5">{children}</div>;
}

/** A cell of the grid: the wide side, or the narrow one. */
export function FlagsCell({ wide, children }: { wide?: boolean; children: ReactNode }) {
	return (
		<div className={cx("flex min-w-0 flex-col gap-3", wide ? "lg:col-span-3" : "lg:col-span-2")}>
			{children}
		</div>
	);
}

/** The ladder's rungs as one row of buttons, the chosen one pressed. */
export function RolloutLadder({
	rungs,
	value,
	disabled,
	onChange,
}: {
	rungs: readonly number[];
	value: number;
	disabled: boolean;
	onChange: (rung: number) => void;
}) {
	return (
		<fieldset
			disabled={disabled}
			className="m-0 grid min-w-0 grid-cols-7 rounded-corner border border-line p-0.5 text-small disabled:opacity-60"
		>
			<legend className="sr-only">Rollout</legend>
			{rungs.map((rung) => (
				<button
					key={rung}
					type="button"
					aria-pressed={rung === value}
					data-plovent-no-autocapture
					onClick={() => onChange(rung)}
					className="press cursor-pointer rounded-corner px-0.5 py-1.5 tabular-nums text-muted transition-colors duration-150 ease-gentle hover:text-ink disabled:cursor-not-allowed aria-pressed:bg-raised aria-pressed:font-medium aria-pressed:text-strong aria-pressed:shadow-hairline"
				>
					{rung}%
				</button>
			))}
		</fieldset>
	);
}

/** A hundred places, one per hash bucket, in an order that scatters them as a hash does. */
const ORDER = (() => {
	const buckets = Array.from({ length: 100 }, (_, i) => i);
	let seed = 7;
	for (let i = buckets.length - 1; i > 0; i--) {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		const j = seed % (i + 1);
		[buckets[i], buckets[j]] = [buckets[j] ?? 0, buckets[i] ?? 0];
	}
	return buckets;
})();

export type Group = "b" | "a" | "out";

/** Which group a hash bucket is in at a rollout: enrolled below it, split by the bucket's parity. */
export const groupOf = (bucket: number, rollout: number): Group =>
	bucket >= rollout ? "out" : bucket % 2 === 0 ? "b" : "a";

const DOT: Record<Group, string> = {
	b: "fill-series-1 stroke-series-1",
	a: "fill-series-2 stroke-series-2",
	out: "fill-line stroke-line-strong",
};

/** A hundred visitors as dots, twenty a row, or ten on a phone; each coloured by what it gets, yours ringed. */
export function PeopleGrid({ rollout, you }: { rollout: number; you: number }) {
	return (
		<>
			<span className="block sm:hidden">
				<PeopleDots rollout={rollout} you={you} cols={10} />
			</span>
			<span className="hidden sm:block">
				<PeopleDots rollout={rollout} you={you} cols={20} />
			</span>
		</>
	);
}

function PeopleDots({ rollout, you, cols }: { rollout: number; you: number; cols: number }) {
	const gap = 14;
	return (
		<svg
			className="block h-auto w-full"
			viewBox={`0 0 ${cols * gap} ${(100 / cols) * gap}`}
			// oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a drawing of who gets what is an image to a screen reader
			role="img"
			aria-label={`Of 100 visitors, ${countOf("b", rollout)} see B, ${countOf("a", rollout)} see A and are counted, ${100 - rollout} are not enrolled.`}
		>
			{ORDER.map((bucket, at) => {
				const cx_ = (at % cols) * gap + gap / 2;
				const cy = Math.floor(at / cols) * gap + gap / 2;
				return (
					<g key={bucket}>
						<circle
							className={cx(
								"transition-colors duration-300 ease-gentle",
								DOT[groupOf(bucket, rollout)],
							)}
							cx={cx_}
							cy={cy}
							r={4.2}
							strokeWidth={1.2}
						/>
						{bucket === you && (
							<circle
								className="stroke-strong"
								fill="none"
								cx={cx_}
								cy={cy}
								r={6.4}
								strokeWidth={1.4}
							/>
						)}
					</g>
				);
			})}
		</svg>
	);
}

/** How many of a hundred are in `group` at `rollout`. */
export const countOf = (group: Group, rollout: number) =>
	ORDER.filter((bucket) => groupOf(bucket, rollout) === group).length;

const SWATCH: Record<Group | "you", string> = {
	b: "bg-series-1",
	a: "bg-series-2",
	out: "bg-line",
	you: "border border-strong",
};

/** The dots' key: each group's swatch, what it gets, and how many. */
export function PeopleKey({ rollout }: { rollout: number }) {
	const rows: ReadonlyArray<{ key: Group | "you"; label: string; count?: number }> = [
		{ key: "b", label: "B, the new button", count: countOf("b", rollout) },
		{ key: "a", label: "A, the page as it is, counted", count: countOf("a", rollout) },
		{ key: "out", label: "Not enrolled: A, not counted", count: 100 - rollout },
		{ key: "you", label: "You" },
	];
	return (
		<ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-label text-muted">
			{rows.map((row) => (
				<li key={row.key} className="inline-flex items-center gap-1.5">
					<i className={cx("inline-block size-2 rounded-full", SWATCH[row.key])} />
					{row.label}
					{row.count !== undefined && (
						<b className="font-medium tabular-nums text-ink">{row.count}</b>
					)}
				</li>
			))}
		</ul>
	);
}

/** A page of the example site in miniature, as variant A or B draws it. */
export function PagePreview({
	variant,
	yours,
	broken,
}: {
	variant: "a" | "b";
	yours: boolean;
	broken: boolean;
}) {
	return (
		<figure className="m-0 flex min-w-0 flex-col gap-1.5">
			<div
				className={cx(
					"flex flex-col gap-2 rounded-corner border bg-page p-3 transition-colors duration-200 ease-gentle",
					yours ? "border-line-strong" : "border-line",
				)}
				aria-hidden="true"
			>
				<div className="flex items-center gap-1.5">
					<i className="size-2 rounded-full bg-accent" />
					<i className="h-1.5 w-10 rounded-full bg-line" />
					{yours && (
						<b className="ms-auto whitespace-nowrap rounded-full bg-raised px-1.5 text-micro font-medium text-strong">
							You get this
						</b>
					)}
				</div>
				<i className="mt-1 h-2.5 w-4/5 rounded-full bg-line-strong" />
				<i className="h-1.5 w-3/5 rounded-full bg-line" />
				<div className="mt-1 flex min-h-8 items-center">
					{variant === "a" ? (
						<span className="rounded-corner border border-line-strong px-2.5 py-1.5 text-label text-ink">
							Sign up
						</span>
					) : broken ? (
						<span className="truncate rounded-corner border border-dashed border-bad px-2 py-1.5 font-mono text-micro text-bad">
							TypeError: plan is undefined
						</span>
					) : (
						<span className="rounded-corner bg-accent px-2.5 py-1.5 text-label font-medium text-white">
							Start free, no card
						</span>
					)}
				</div>
			</div>
			<figcaption className="flex items-center gap-1.5 text-label text-muted">
				<i
					className={cx(
						"inline-block size-2 rounded-full",
						variant === "a" ? "bg-series-2" : "bg-series-1",
					)}
				/>
				{variant === "a" ? "A, control" : "B, variant"}
				{yours && <span className="sr-only">, the one you get</span>}
			</figcaption>
		</figure>
	);
}

export interface Interval {
	label: string;
	group: "a" | "b";
	/** The conversion rate, and its 95% interval, as fractions. */
	rate: number;
	low: number;
	high: number;
	/** The figure beside it: "4.1% · 212 of 5,180". */
	display: string;
}

/** Each variant's conversion as a point on its interval, on one shared axis. */
export function IntervalChart({ rows }: { rows: readonly Interval[] }) {
	const lo = Math.max(0, Math.min(...rows.map((r) => r.low)) - 0.004);
	const hi = Math.max(...rows.map((r) => r.high)) + 0.004;
	const x = (v: number) => 4 + ((v - lo) / (hi - lo || 1)) * 192;
	return (
		<div className="flex flex-col gap-2.5">
			{rows.map((row) => (
				<div key={row.group} className="grid grid-cols-1 gap-1">
					<div className="flex items-baseline justify-between gap-2 text-small">
						<span className="inline-flex items-center gap-1.5 text-ink">
							<i
								className={cx(
									"inline-block size-2 rounded-full",
									row.group === "a" ? "bg-series-2" : "bg-series-1",
								)}
							/>
							{row.label}
						</span>
						<span className="tabular-nums text-muted">{row.display}</span>
					</div>
					<svg className="block h-3 w-full" viewBox="0 0 200 12" preserveAspectRatio="none">
						<line className="chart-grid" x1={0} x2={200} y1={6} y2={6} />
						<line
							className={cx(
								"transition-all duration-500 ease-out",
								row.group === "a" ? "stroke-series-2" : "stroke-series-1",
							)}
							x1={x(row.low)}
							x2={x(row.high)}
							y1={6}
							y2={6}
							strokeWidth={6}
							strokeLinecap="round"
							opacity={0.45}
						/>
						<line
							className="stroke-strong transition-all duration-500 ease-out"
							x1={x(row.rate)}
							x2={x(row.rate)}
							y1={1}
							y2={11}
							strokeWidth={2}
						/>
					</svg>
				</div>
			))}
		</div>
	);
}

/** The guardrail's last checks, B's line against A's. */
export function GuardrailLine({
	a,
	b,
	limit,
}: {
	/** Exceptions per exposed person at each check, as fractions. */
	a: readonly number[];
	b: readonly number[];
	/** About where B's breaches: the chart is drawn a little taller, so a breach climbs most of it. */
	limit: number;
}) {
	const top = Math.max(limit * 1.6, ...b, ...a);
	const n = Math.max(a.length, b.length);
	const x = (i: number) => (n < 2 ? 0 : (i / (n - 1)) * 200);
	const y = (v: number) => 46 - (v / top) * 42;
	const path = (values: readonly number[]) =>
		values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
	return (
		<svg
			className="block h-12 w-full overflow-visible"
			viewBox="0 0 200 48"
			preserveAspectRatio="none"
			aria-hidden="true"
		>
			<path
				className="stroke-series-2"
				fill="none"
				d={path(a)}
				strokeWidth={1.5}
				vectorEffect="non-scaling-stroke"
			/>
			<path
				className="stroke-series-1"
				fill="none"
				d={path(b)}
				strokeWidth={2}
				vectorEffect="non-scaling-stroke"
			/>
		</svg>
	);
}

/** A button on the stop's own scale, plain or a warning. */
export function FlagsAction({
	tone = "plain",
	disabled,
	onClick,
	children,
}: {
	tone?: "plain" | "danger";
	disabled?: boolean;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			disabled={disabled}
			data-plovent-no-autocapture
			onClick={onClick}
			className={cx(
				"press inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-corner border px-3 py-1.5 text-small font-medium disabled:cursor-not-allowed disabled:opacity-50",
				tone === "danger"
					? "border-bad text-bad hover:bg-bad/10"
					: "border-line-strong text-ink hover:bg-raised",
			)}
		>
			{children}
		</button>
	);
}

export interface Change {
	id: number;
	who: "You" | "Your agent" | "Guardrails";
	what: string;
	why?: string;
	when: string;
}

const WHO: Record<Change["who"], string> = {
	You: "bg-ink",
	"Your agent": "bg-agent-change",
	Guardrails: "bg-bad",
};

/** A row rises in once, when it is added. */
const rise = (el: HTMLElement | null) => {
	if (el) riseIn(el, false);
};

/** The flag's record, newest first: who changed it, what, why, and when. */
export function ChangeList({ changes }: { changes: readonly Change[] }) {
	return (
		<ol className="m-0 flex list-none flex-col p-0">
			{changes.map((change) => (
				<li
					key={change.id}
					ref={rise}
					className="flex gap-2.5 border-t border-line py-2 first:border-t-0 first:pt-0"
				>
					<i className={cx("mt-1.5 inline-block size-2 flex-none rounded-full", WHO[change.who])} />
					<span className="flex min-w-0 flex-col gap-0.5">
						<span className="flex flex-wrap items-baseline justify-between gap-x-2 text-small">
							<span className="text-ink">
								<b className="font-medium text-strong">{change.who}</b> {change.what}
							</span>
							<span className="tabular-nums text-label text-muted">{change.when}</span>
						</span>
						{change.why && <span className="text-label text-muted text-pretty">{change.why}</span>}
					</span>
				</li>
			))}
		</ol>
	);
}
