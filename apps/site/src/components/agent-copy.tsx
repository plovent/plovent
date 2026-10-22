import { type CSSProperties, useEffect, useRef, useState } from "react";

import { cx } from "../lib/cx.ts";
import { GlassLayer } from "./glass-layer.tsx";

/**
 * What the button hands a coding agent: a task line, a working snippet and
 * the `installing-plovent` skill (agent-brief.ts), as the liquid-glass-js and
 * materials3d buttons hand theirs over. About 9 KB gzipped, so it is a chunk
 * of its own, loaded once the page is idle or as someone reaches for the
 * button, and kept here once it has: a click then writes it at once, within
 * the gesture, as Safari's clipboard asks.
 */
let brief: string | undefined;
let loading: Promise<string> | undefined;
function loadBrief(): Promise<string> {
	loading ??= import("./agent-brief.ts").then(
		(module) => (brief = module.briefFor(location.origin)),
		(error: unknown) => {
			// A chunk that failed to arrive is asked for again next time.
			loading = undefined;
			throw error;
		},
	);
	return loading;
}
const preload = () => void loadBrief().catch(() => {});

/** How long "Copied" stays up: long enough to read before you're back in the editor. */
const HOLD_MS = 2200;

/** The labels trade places in one cell, so the button keeps its width. */
const LABEL =
	"col-start-1 row-start-1 transition duration-200 ease-out motion-reduce:transition-opacity";
const HIDDEN = "translate-y-1.25 opacity-0 blur-xs";

/** Each coding agent's mark splays out on hover, the same affordance as the other projects'. */
const MARK =
	"block size-4 transition-transform duration-400 ease-out motion-reduce:transition-none";

function AgentMarks() {
	return (
		<span className="inline-flex items-center gap-1.25 opacity-90" aria-hidden="true">
			<svg
				className={cx(MARK, "-rotate-6 group-hover:-translate-x-0.75 group-hover:-rotate-12")}
				viewBox="0 0 24 24"
				fill="currentColor"
				fillRule="evenodd"
				clipRule="evenodd"
			>
				<path d="M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z" />
			</svg>
			<svg
				className={cx(
					MARK,
					"group-hover:-translate-x-0.25 group-hover:-translate-y-0.25 group-hover:rotate-6 group-hover:scale-110",
				)}
				viewBox="0 0 24 24"
				fill="currentColor"
				fillRule="evenodd"
			>
				<path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" />
			</svg>
			<svg
				className={cx(
					MARK,
					"group-hover:translate-x-0.25 group-hover:translate-y-0.5 group-hover:-rotate-6 group-hover:scale-110",
				)}
				viewBox="82.65 82.65 634.71 634.71"
				fill="currentColor"
				fillRule="evenodd"
			>
				<path d="M165.29 165.29H517.36V400H400V517.36H282.65V634.72H165.29ZM282.65 282.65V400H400V282.65Z" />
				<path d="M517.36 400H634.72V634.72H517.36Z" />
			</svg>
			<svg
				className={cx(MARK, "rotate-6 group-hover:translate-x-0.75 group-hover:rotate-12")}
				viewBox="0 0 24 24"
				fill="currentColor"
				fillRule="evenodd"
			>
				<path d="M16 6H8v12h8V6zm4 16H4V2h16v20z" />
			</svg>
		</span>
	);
}

/**
 * "Copy for your agent": hands plovent to a coding agent in one paste, whichever
 * agent it is. The brief is plain text, so it needs no skills folder.
 */
export function AgentCopy({
	enter,
	onCopy,
}: {
	/** Arrives on first view after this many ms (see the `enter` utility). */
	enter?: number;
	/** Told about each copy, before the clipboard is tried. */
	onCopy?: (button: HTMLButtonElement) => void;
}) {
	const [state, setState] = useState<"copied" | "failed" | undefined>();
	const [status, setStatus] = useState("");
	const reset = useRef<ReturnType<typeof setTimeout>>(undefined);

	// The brief, once the page has settled: after the first load, never in it.
	useEffect(() => {
		if ("requestIdleCallback" in window) {
			const idle = requestIdleCallback(preload, { timeout: 5000 });
			return () => cancelIdleCallback(idle);
		}
		const timer = setTimeout(preload, 2000);
		return () => clearTimeout(timer);
	}, []);

	const copy = async (button: HTMLButtonElement) => {
		onCopy?.(button);
		try {
			await navigator.clipboard.writeText(brief ?? (await loadBrief()));
			setState("copied");
			setStatus("Copied the brief for your agent");
		} catch {
			// The clipboard was refused: an insecure context, or permission denied.
			setState("failed");
			setStatus("Could not copy the brief for your agent");
		}
		clearTimeout(reset.current);
		reset.current = setTimeout(() => setState(undefined), HOLD_MS);
	};

	return (
		<>
			<button
				className={cx(
					"group press relative isolate inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-full ps-3.5 pe-4 font-sans text-small font-medium leading-none text-hero-ink frost-ghost hover:frost-ghost-hover",
					enter !== undefined && "enter",
				)}
				style={enter === undefined ? undefined : ({ "--d": enter } as CSSProperties)}
				type="button"
				data-copied={state === "copied" || undefined}
				data-failed={state === "failed" || undefined}
				onPointerEnter={preload}
				onFocus={preload}
				onClick={(event) => void copy(event.currentTarget)}
			>
				<GlassLayer radius={22} depth={8} dome={6} strength={18} blur={5} />
				<AgentMarks />
				<span className="grid" aria-hidden="true">
					<span
						className={cx(
							LABEL,
							"group-data-copied:-translate-y-1.25 group-data-copied:opacity-0 group-data-copied:blur-xs group-data-failed:-translate-y-1.25 group-data-failed:opacity-0 group-data-failed:blur-xs",
						)}
					>
						Copy for your agent
					</span>
					<span
						className={cx(
							LABEL,
							HIDDEN,
							"text-good group-data-copied:translate-y-0 group-data-copied:opacity-100 group-data-copied:blur-none",
						)}
					>
						Copied
					</span>
					<span
						className={cx(
							LABEL,
							HIDDEN,
							"group-data-failed:translate-y-0 group-data-failed:opacity-100 group-data-failed:blur-none",
						)}
					>
						Copy failed
					</span>
				</span>
				<span className="sr-only">Copy a brief about plovent for your coding agent</span>
			</button>
			<p className="sr-only" aria-live="polite">
				{status}
			</p>
		</>
	);
}
