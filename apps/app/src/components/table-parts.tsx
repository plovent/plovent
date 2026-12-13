import { ArrowDownIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

/** A table wider than its card scrolls sideways within it, not the page. */
export function ScrollX({ children }: { children: ReactNode }) {
	return <div className="overflow-x-auto">{children}</div>;
}

/**
 * A column's heading that orders the table by it: pressed, it asks; the one
 * ordered by carries the arrow. Its cell says `aria-sort`.
 */
export function SortButton({
	label,
	title,
	sorted,
	onSort,
}: {
	label: string;
	/** What the column is, on hover. */
	title: string;
	sorted: boolean;
	onSort: () => void;
}) {
	return (
		<button
			type="button"
			title={title}
			onClick={onSort}
			className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-corner transition-transform duration-150 ease-out active:scale-95"
		>
			{label}
			{sorted ? <ArrowDownIcon aria-hidden size={12} /> : null}
		</button>
	);
}

/**
 * A cell's value that opens more of it, a panel or another view: a link's
 * colour, pressed in as other buttons are.
 */
export function CellButton({
	title,
	onClick,
	children,
}: {
	/** What it opens, on hover. */
	title: string;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			title={title}
			className="cursor-pointer rounded-corner text-start text-kumo-link transition-transform duration-160 ease-out hover:underline focus-visible:outline-2 focus-visible:outline-kumo-brand active:scale-97 motion-reduce:transition-none motion-reduce:active:scale-100"
		>
			{children}
		</button>
	);
}

/** A figure's move, green where it's for the better, red where for the worse, plain where neither. */
export function Moved({ better, children }: { better: boolean | null; children: ReactNode }) {
	return (
		<span
			className={
				better === null ? "text-kumo-subtle" : better ? "text-kumo-success" : "text-kumo-danger"
			}
		>
			{children}
		</span>
	);
}
