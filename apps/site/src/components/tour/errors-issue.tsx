/**
 * The errors panel's pieces of an issue page: a row in the issue list, the
 * figures, the about list, and the stack trace, source-mapped or as thrown.
 */

import { type ReactNode, useEffect, useRef } from "react";

import { cx } from "@plovent/ui";
import { Morph } from "../morph.tsx";

/** A frame as the issue page lists it. */
export interface IssueFrame {
	readonly fn: string;
	/** Where it is: a path, or "native" for the engine's own. */
	readonly file: string;
	readonly line?: number;
	readonly col?: number;
	/** The site's own code, as opposed to a library's or the engine's. */
	readonly inApp: boolean;
}

/** A few lines of source around a frame, its own line marked. */
export interface SourceContext {
	readonly first: number;
	readonly lines: readonly string[];
	readonly at: number;
}

/** One issue in the list: its error, how often, and how recently. */
export function IssueRow({
	type,
	message,
	meta,
	badge,
	selected,
	flash,
	onSelect,
}: {
	type: string;
	message: string;
	meta: string;
	badge?: ReactNode;
	selected?: boolean;
	/** Changes on each new occurrence, which washes the row once. */
	flash?: number;
	onSelect?: () => void;
}) {
	const ref = useRef<HTMLButtonElement & HTMLDivElement>(null);
	useEffect(() => {
		if (!flash || !ref.current) return;
		const wash = getComputedStyle(ref.current).getPropertyValue("--accent-wash").trim();
		if (!wash) return;
		ref.current.animate([{ backgroundColor: wash }, { backgroundColor: "transparent" }], {
			duration: 900,
			easing: "ease",
		});
	}, [flash]);
	const body = (
		<>
			<span className="flex min-w-0 items-center gap-2">
				<span className="truncate font-mono text-label">
					<span className="font-semibold text-strong">{type}</span>
					{message && <span className="text-muted">: {message}</span>}
				</span>
				{badge}
			</span>
			<span className="text-label text-muted tabular-nums">{meta}</span>
		</>
	);
	const row =
		"grid w-full min-w-0 gap-1 rounded-corner border px-3 py-2.5 text-start transition-colors duration-200 ease-gentle";
	if (!onSelect) {
		return <div className={cx(row, "border-transparent opacity-70")}>{body}</div>;
	}
	return (
		<button
			ref={ref}
			type="button"
			aria-pressed={selected}
			onClick={onSelect}
			className={cx(
				row,
				"press cursor-pointer",
				selected ? "border-line-strong bg-raised" : "border-transparent hover:bg-raised",
			)}
		>
			{body}
		</button>
	);
}

/** A figure on the issue page: what it counts, the number, a note. */
export function IssueStat({ label, value, note }: { label: string; value: string; note: string }) {
	return (
		<div className="grid min-w-0 gap-0.5 rounded-corner border border-line px-3 py-2 max-xs:px-2">
			<span className="text-label text-muted">{label}</span>
			<span className="text-count font-medium text-strong tabular-nums">
				<Morph value={value} />
			</span>
			<span className="truncate text-label text-muted">{note}</span>
		</div>
	);
}

/** The issue's figures side by side. */
export function IssueStats({ children }: { children: ReactNode }) {
	return <div className="grid grid-cols-3 gap-2">{children}</div>;
}

/** The issue's facts, a term and its value a row. */
export function AboutList({ rows }: { rows: ReadonlyArray<readonly [string, ReactNode]> }) {
	return (
		<dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-2 text-label">
			{rows.map(([term, value]) => (
				<div key={term} className="grid min-w-0 gap-0.5">
					<dt className="text-muted">{term}</dt>
					<dd className="m-0 truncate text-strong">{value}</dd>
				</div>
			))}
		</dl>
	);
}

const where = (frame: IssueFrame) =>
	frame.line === undefined ? frame.file : `${frame.file}:${frame.line}:${frame.col ?? 0}`;

/** The stack, top frame first; the top frame's source under it where there is source. */
export function StackFrames({
	frames,
	context,
	more,
}: {
	frames: readonly IssueFrame[];
	context?: SourceContext | undefined;
	/** What the list leaves out, said in one line after it. */
	more?: string | undefined;
}) {
	const firstApp = frames.findIndex((frame) => frame.inApp);
	return (
		<ol className="m-0 grid list-none gap-1 p-0 font-mono text-label">
			{frames.map((frame, i) => (
				<li
					// oxlint-disable-next-line react/no-array-index-key -- a stack's frames are its order
					key={i}
					className={cx(
						"grid min-w-0 gap-1 rounded-corner border px-3 py-2",
						frame.inApp ? "border-line" : "border-transparent text-muted",
					)}
				>
					<span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
						<span className={cx("font-semibold", frame.inApp ? "text-strong" : "text-muted")}>
							{frame.fn}
						</span>
						<span className="min-w-0 break-all text-muted">{where(frame)}</span>
					</span>
					{i === firstApp && context && (
						<pre className="m-0 overflow-x-auto rounded-corner bg-raised py-1.5 leading-body">
							<code>
								{context.lines.map((text, j) => {
									const line = context.first + j;
									return (
										<span
											key={line}
											className={cx(
												"flex gap-3 px-2",
												line === context.at ? "bg-warn-tint text-strong" : "text-ink",
											)}
										>
											<span className="w-6 shrink-0 text-end text-muted select-none">{line}</span>
											<span className="whitespace-pre">{text.replaceAll("\t", "  ")}</span>
										</span>
									);
								})}
							</code>
						</pre>
					)}
				</li>
			))}
			{more && <li className="px-3 py-1 font-sans text-muted">{more}</li>}
		</ol>
	);
}
