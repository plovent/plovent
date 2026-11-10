import type { ReactNode } from "react";

/**
 * A picker's width in a row of them: as wide as an event's or a property's
 * name reads, never past the row.
 */
export function Slot({ children, narrow = false }: { children: ReactNode; narrow?: boolean }) {
	return <div className={narrow ? "w-48 max-w-full" : "w-56 max-w-full"}>{children}</div>;
}

/** Across the page's grid, both columns: a notice above the cards. */
export function Wide({ children }: { children: ReactNode }) {
	return <div className="col-span-full">{children}</div>;
}
