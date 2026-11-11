import { type CSSProperties, useRef, useState } from "react";

import { cx } from "@plovent/ui";

/** The labels in the copy cell trade places: the idle one rises out as another rises in. */
const LABEL =
	"col-start-1 row-start-1 text-center transition duration-200 ease-out motion-reduce:transition-opacity";
const HIDDEN = "translate-y-1.25 opacity-0 blur-xs";

interface CopyCommandProps {
	/** The shell command, shown after a prompt and copied whole. */
	command: string;
	/** A link to send rather than a command to run: no prompt, and said so. */
	link?: boolean;
	/** A line of code to paste rather than a command to run: no prompt, and said so. */
	snippet?: boolean;
	/**
	 * A token to keep, not a command: no prompt, said so, never read out in
	 * its label, and left out of the page's recordings and autocapture.
	 */
	secret?: boolean;
	/** Inside another box that draws the frame (InstallCommand): no border or glass of its own. */
	inset?: boolean;
	/** Arrives on first view after this many ms (the `enter` utility). */
	enter?: number;
	/** Told about each copy, before the clipboard is tried. */
	onCopy?: (button: HTMLButtonElement) => void;
}

/**
 * A shell command to copy. If the clipboard is refused the command is selected
 * instead, and the label says which happened.
 */
export function CopyCommand({
	command,
	link = false,
	snippet = false,
	secret = false,
	inset = false,
	enter,
	onCopy,
}: CopyCommandProps) {
	const noun = link ? "link" : secret ? "token" : snippet ? "snippet" : "command";
	const [state, setState] = useState<"copied" | "selected" | undefined>();
	const [status, setStatus] = useState("");
	const text = useRef<HTMLSpanElement>(null);
	const reset = useRef<ReturnType<typeof setTimeout>>(undefined);

	const copy = async (button: HTMLButtonElement) => {
		onCopy?.(button);
		try {
			await navigator.clipboard.writeText(command);
			setState("copied");
			setStatus(`Copied the ${noun}`);
		} catch {
			const selection = getSelection();
			if (text.current && selection) {
				const range = document.createRange();
				range.selectNodeContents(text.current);
				selection.removeAllRanges();
				selection.addRange(range);
			}
			setState("selected");
			setStatus(`Selected the ${noun}; press Command or Control C to copy it`);
		}
		clearTimeout(reset.current);
		reset.current = setTimeout(() => setState(undefined), 1800);
	};

	return (
		<>
			<button
				className={cx(
					"group tap-none inline-flex min-h-11 max-w-full cursor-pointer items-center gap-3.5 rounded-corner ps-3.5 pe-1.5 text-start font-mono text-small leading-none text-ink transition-transform duration-160 ease-out active:scale-98 motion-reduce:transition-none motion-reduce:active:scale-100 max-xs:gap-2.5 max-xs:text-label",
					!inset && "border border-dashed border-line-strong bg-glass backdrop-blur-sm",
					inset && "min-w-0 flex-1",
					enter !== undefined && "enter",
					// A token is read whole, so it wraps where a command ends in an ellipsis.
					secret ? "plovent-no-capture min-w-0 py-1.5" : "whitespace-nowrap",
				)}
				style={enter === undefined ? undefined : ({ "--d": enter } as CSSProperties)}
				type="button"
				data-plovent-no-autocapture={onCopy !== undefined || secret || undefined}
				data-copied={state === "copied" || undefined}
				data-selected={state === "selected" || undefined}
				aria-label={secret ? "Copy the token" : `Copy the ${noun}, ${command}`}
				onClick={(event) => void copy(event.currentTarget)}
			>
				{/* Where there's too little room, the command ends in an ellipsis: the copy is still whole. */}
				<span ref={text} className={cx("min-w-0", secret ? "break-all leading-snug" : "truncate")}>
					{!link && !secret && !snippet && <span className="text-accent">$ </span>}
					{command}
				</span>
				<span
					className="grid flex-none rounded-corner bg-raised px-2.25 py-1.75 font-mono text-label font-medium uppercase leading-none tracking-label transition-colors duration-200 ease-gentle group-hover:bg-line group-data-copied:bg-good-tint group-data-copied:text-good"
					aria-hidden="true"
				>
					<span
						className={cx(
							LABEL,
							"group-data-copied:-translate-y-1.25 group-data-copied:opacity-0 group-data-copied:blur-xs group-data-selected:-translate-y-1.25 group-data-selected:opacity-0 group-data-selected:blur-xs",
						)}
					>
						Copy
					</span>
					<span
						className={cx(
							LABEL,
							HIDDEN,
							"group-data-copied:translate-y-0 group-data-copied:opacity-100 group-data-copied:blur-none",
						)}
					>
						Copied
					</span>
					<span
						className={cx(
							LABEL,
							HIDDEN,
							"group-data-selected:translate-y-0 group-data-selected:opacity-100 group-data-selected:blur-none",
						)}
					>
						Selected
					</span>
				</span>
			</button>
			<p className="sr-only" aria-live="polite">
				{status}
			</p>
		</>
	);
}
