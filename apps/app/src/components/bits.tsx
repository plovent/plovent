/**
 * Small pieces of markup the people, replays and cohorts screens share,
 * each owning its classes: a form a field submits on Enter, text cut to
 * one line, a list that scrolls in place, a field of a set width, lines
 * kept as they're indented, a word with a shorter one for a phone, what
 * only a phone shows, and a name that breaks where it must.
 */

import type { ReactNode } from "react";

/** Fields that submit on Enter, as a search does: `search` says it's one to a screen reader. */
export function SubmitOnEnter({
	onSubmit,
	search,
	children,
}: {
	onSubmit: () => void;
	/** A search, landmarked as one. */
	search?: boolean;
	children: ReactNode;
}) {
	const form = (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				onSubmit();
			}}
		>
			{children}
		</form>
	);
	return search ? <search>{form}</search> : form;
}

/** Text cut to one line, as wide as it may be, in full on hover where it's text. */
export function OneLine({ children, title }: { children: ReactNode; title?: string }) {
	return (
		<span className="block min-w-0 max-w-full truncate" title={title}>
			{children}
		</span>
	);
}

/** A tall list that scrolls in its place on the card. */
export function Scrolls({ children }: { children: ReactNode }) {
	return <div className="max-h-96 overflow-y-auto">{children}</div>;
}

/** A picker or field of a set width beside others in a row. */
export function FieldWidth({ children }: { children: ReactNode }) {
	return <div className="w-56 max-w-full">{children}</div>;
}

/** A number's field beside others in a row: a few digits wide. */
export function NumberWidth({ children }: { children: ReactNode }) {
	return <div className="w-44 max-w-full">{children}</div>;
}

/** A control a row never squeezes: a switch whose label would wrap under it otherwise. */
export function Unsqueezed({ children }: { children: ReactNode }) {
	return <div className="shrink-0">{children}</div>;
}

/** A field that takes what's left of its row, up to a long address's width, on a row of its own where too little is left. */
export function Wider({ children }: { children: ReactNode }) {
	return <div className="min-w-0 max-w-xl flex-1 basis-72">{children}</div>;
}

/** A line whose leading spaces say how deep it sits: a condition in a group. */
export function Indented({ children }: { children: ReactNode }) {
	return <span className="whitespace-pre-wrap">{children}</span>;
}

/** What a list shows under a row's name on a phone, where its own column is hidden: a status or a kind. */
export function OnPhone({ children }: { children: ReactNode }) {
	return <span className="inline-flex self-start sm:hidden">{children}</span>;
}

/** Code to copy, its lines as they are: scrolled across rather than widening the page. */
export function Snippet({ children }: { children: string }) {
	return (
		<pre className="overflow-x-auto rounded-md bg-kumo-tint p-3 font-mono text-xs">{children}</pre>
	);
}

/** What a phone has no room for beside a row's name: a copy button. */
export function OffPhone({ children }: { children: ReactNode }) {
	return <span className="inline-flex whitespace-pre max-sm:hidden">{children}</span>;
}

/**
 * What a row shows under its name on a phone across the cell's width, where
 * its own columns are hidden: an address to copy, its actions. `OnPhone`
 * sizes to what it holds; this keeps a long address within the cell.
 */
export function OnPhoneAcross({ children }: { children: ReactNode }) {
	return <div className="min-w-0 sm:hidden">{children}</div>;
}

/** A name with no spaces to break at, an email or an id: broken where the line ends, never run past its cell. */
export function Breaks({ children }: { children: ReactNode }) {
	return <span className="wrap-anywhere">{children}</span>;
}

/** A word, and a shorter one shown in its place on a phone, where a screen reader still hears the whole one. */
export function Shortened({ children, short }: { children: string; short: string }) {
	return (
		<>
			<span className="max-sm:sr-only">{children}</span>
			<span className="sm:hidden" aria-hidden="true">
				{short}
			</span>
		</>
	);
}
