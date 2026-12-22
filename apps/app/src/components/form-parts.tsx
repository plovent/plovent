/**
 * The small pieces the flag and experiment forms are built of, in Kumo's
 * palette: a part of a form set apart (a rule, a metric), what's wrong with
 * a field that says it nowhere of its own, and a link to another screen
 * with a search of its own, the project and range kept; a text file picked
 * and read into a field.
 */

import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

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
	to: "/flags" | "/experiments" | "/slots/edit" | "/search" | "/alerts" | "/paths" | "/replays";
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

/**
 * A text file picked and read here, as a key file is: its text handed on,
 * never uploaded on its own. A file over `maxBytes` is refused unread.
 */
export function TextFile({
	id,
	label,
	accept,
	maxBytes,
	tooLarge,
	onText,
}: {
	id: string;
	label: string;
	accept: string;
	maxBytes: number;
	/** What's said of a file over `maxBytes`. */
	tooLarge: string;
	onText: (text: string) => void;
}) {
	const [problem, setProblem] = useState<string | null>(null);
	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={id} className="text-sm text-kumo-default">
				{label}
			</label>
			<input
				id={id}
				type="file"
				accept={accept}
				className="text-sm text-kumo-default"
				onChange={(event) => {
					const file = event.target.files?.[0];
					// Picked again, the same file is read again.
					event.target.value = "";
					if (!file) return;
					if (file.size > maxBytes) {
						setProblem(tooLarge);
						return;
					}
					setProblem(null);
					file.text().then(onText, () => setProblem("That file couldn't be read."));
				}}
			/>
			{problem && <Problem>{problem}</Problem>}
		</div>
	);
}
