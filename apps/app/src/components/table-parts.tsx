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
