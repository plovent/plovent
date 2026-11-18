/**
 * The small pieces the flag and experiment forms are built of, in Kumo's
 * palette: a part of a form set apart (a rule, a metric), what's wrong with
 * a field that says it nowhere of its own, and a link to another screen
 * with a search of its own, the project and range kept.
 */

import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

/** A part of a form set apart: one rule, one metric. */
export function FormPart({ children }: { children: ReactNode }) {
	return <div className="rounded-lg border border-kumo-line p-4">{children}</div>;
}

/** What's wrong, where no field of its own says it: a list's, a picker's. */
export function Problem({ children }: { children: ReactNode }) {
	return (
		<span role="alert" className="text-sm text-kumo-danger">
			{children}
		</span>
	);
}

/** A link to one of the app's lists with a search of its own, as a form opens there. */
export function SearchLink({
	to,
	search,
	children,
}: {
	to: "/flags" | "/experiments" | "/slots/edit";
	search: Record<string, string | boolean>;
	children: ReactNode;
}) {
	return (
		<Link
			to={to}
			search={(previous) => ({ ...previous, ...search }) as never}
			className="inline-flex items-center gap-1.5 text-sm text-kumo-link hover:underline"
		>
			{children}
		</Link>
	);
}
