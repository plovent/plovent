import { Button } from "@cloudflare/kumo/components/button";
import { ArrowDownRightIcon, UsersIcon } from "@phosphor-icons/react";
import type { CSSProperties, ReactNode } from "react";

// The bars are drawn in the charts' first colour.
import "virtual:kumo-chart.css";

/** One of a funnel's steps, as its row says it. */
export interface FunnelStepRow {
	step: number;
	label: ReactNode;
	/** Who reached it, said. */
	persons: string;
	/** Its share of the first step, 0 to 1: its bar. */
	fill: number;
	/** The step before's share of the first, 0 to 1: what dropped is drawn between. */
	before: number;
	/** The figures under its bar: of the first, from the one before, the time it took. */
	facts: ReadonlyArray<{ label: string; value: string }>;
	/** Who dropped before it, said; none for the first step. */
	dropped?: string;
	/** Whether anyone reached it, and dropped before it: a button opens no one otherwise. */
	anyone: boolean;
	anyoneDropped?: boolean;
}

/**
 * A funnel's steps, one under the next: each its bar, as wide as its share
 * of the first step, with the share that dropped before it drawn faint
 * beside it, its figures under it, and who reached it or dropped before it
 * a button that opens them.
 */
export function FunnelSteps({
	steps,
	onOpen,
}: {
	steps: readonly FunnelStepRow[];
	/** Opens those who reached a step, or with `dropped`, who reached the one before and not it. */
	onOpen: (step: number, dropped: boolean) => void;
}) {
	return (
		<ol className="flex flex-col gap-5">
			{steps.map((step) => (
				<li key={step.step} className="flex min-w-0 flex-col gap-2">
					<div className="flex min-w-0 items-baseline justify-between gap-3">
						<span className="flex min-w-0 items-baseline gap-2">
							<span className="text-sm tabular-nums text-kumo-subtle">{step.step}</span>
							<span className="min-w-0 truncate font-medium text-kumo-default">{step.label}</span>
						</span>
						<span className="text-lg font-semibold tabular-nums text-kumo-strong">
							{step.persons}
						</span>
					</div>
					<div
						className="funnel-bar h-7 w-full rounded-md bg-kumo-recessed"
						style={{ "--fill": step.fill, "--before": step.before } as CSSProperties}
						aria-hidden
					/>
					<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
						<dl className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
							{step.facts.map((fact) => (
								<div key={fact.label} className="flex gap-1">
									<dt className="text-kumo-subtle">{fact.label}</dt>
									<dd className="tabular-nums text-kumo-default">{fact.value}</dd>
								</div>
							))}
						</dl>
						<div className="flex flex-wrap gap-2">
							<Button
								size="sm"
								variant="secondary"
								icon={<UsersIcon />}
								disabled={!step.anyone}
								onClick={() => onOpen(step.step, false)}
							>
								{step.persons} {step.step === 1 ? "entered" : "converted"}
							</Button>
							{step.dropped !== undefined && (
								<Button
									size="sm"
									variant="ghost"
									icon={<ArrowDownRightIcon />}
									disabled={!step.anyoneDropped}
									onClick={() => onOpen(step.step, true)}
								>
									{step.dropped} dropped off
								</Button>
							)}
						</div>
					</div>
				</li>
			))}
		</ol>
	);
}
