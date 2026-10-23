/**
 * A slider over a few named stops: the browser's own range input, so a
 * keyboard, a screen reader and a touch all work as they do everywhere, styled
 * by the `range` utility. Its label and value sit above it, the stops' names
 * under it, each under the place the thumb stops for it.
 */

import { type CSSProperties, type ReactNode, useId } from "react";

import { Morph } from "./morph.tsx";

export function Range({
	label,
	unit,
	stops,
	index,
	display,
	valueText,
	onChange,
}: {
	/** What the slider sets, for a screen reader: what it shows is the value and its unit. */
	label: string;
	/** What the value counts, after it: "events a month". */
	unit?: string;
	/** Each stop's short name, under the track: 100k, 1M. */
	stops: readonly string[];
	/** The chosen stop. */
	index: number;
	/** The chosen value, shown large beside the label. */
	display: string;
	/** The chosen value as a screen reader says it: "10 million events a month". */
	valueText: string;
	onChange: (index: number, input: HTMLInputElement) => void;
}): ReactNode {
	const id = useId();
	const last = stops.length - 1;
	return (
		<div className="grid gap-space-m">
			<div className="flex items-baseline gap-space-s">
				<label htmlFor={id} className="sr-only">
					{label}
				</label>
				<output
					htmlFor={id}
					className="font-display text-stat font-medium leading-none tracking-head tabular-nums text-strong"
				>
					<Morph value={display} />
				</output>
				{unit && <span className="text-body text-muted">{unit}</span>}
			</div>
			<input
				id={id}
				type="range"
				className="range"
				min={0}
				max={last}
				step={1}
				value={index}
				aria-valuetext={valueText}
				onChange={(event) => onChange(Number(event.currentTarget.value), event.currentTarget)}
				style={{ "--fill": last > 0 ? index / last : 0 } as CSSProperties}
			/>
			<div className="range-ticks" aria-hidden="true">
				{stops.map((stop, i) => (
					<span key={stop} data-on={i === index ? "" : undefined}>
						{stop}
					</span>
				))}
			</div>
		</div>
	);
}
