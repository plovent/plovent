import type { ReactNode } from "react";

import { Label } from "./label.tsx";

/** Stats in dashed cells, as many to a row as fit. */
export function StatGrid({ children }: { children: ReactNode }) {
	return (
		<div className="grid grid-cols-facts border-s border-t border-dashed border-line-strong">
			{children}
		</div>
	);
}

/** One figure, its label above, what it means below. */
export function Stat({
	label,
	figure,
	children,
}: {
	/** A label above the figure, where the figure and its words don't say it already. */
	label?: string;
	figure: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="grid content-start gap-2.5 border-e border-b border-dashed border-line-strong p-6">
			{label && <Label>{label}</Label>}
			<span className="font-display text-stat font-medium leading-none tracking-head tabular-nums text-strong">
				{figure}
			</span>
			<p className="text-small text-pretty text-muted">{children}</p>
		</div>
	);
}

/** A figure's unit, quieter than the figure. */
export function StatUnit({ children }: { children: ReactNode }) {
	return <small className="text-body tracking-normal text-muted">{children}</small>;
}
