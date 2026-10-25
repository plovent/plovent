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

/**
 * The harnesses most people code with in October 2026 (Stack Overflow's and
 * Ramp's surveys), and DeepSeek's, new and fast-rising: their marks, left to
 * right, each with how it splays. Claude Code's and OpenAI's as the other
 * projects' buttons have them; Cursor's, GitHub Copilot's and DeepSeek's from
 * simple-icons 16.35.0 (CC0), drawn with its nonzero fill. Trademarks of
 * their owners.
 */
const AGENTS = [
	{
		name: "Claude Code",
		rule: "evenodd",
		splay: "-rotate-6 group-hover:-translate-x-1 group-hover:-rotate-12",
		d: "M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z",
	},
	{
		name: "Codex",
		rule: "evenodd",
		splay:
			"-rotate-3 group-hover:-translate-x-0.5 group-hover:-translate-y-0.25 group-hover:-rotate-6 group-hover:scale-110",
		d: "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z",
	},
	{
		name: "Cursor",
		rule: "nonzero",
		splay: "group-hover:-translate-y-0.5 group-hover:scale-110",
		d: "M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23",
	},
	{
		name: "GitHub Copilot",
		rule: "nonzero",
		splay:
			"rotate-3 group-hover:translate-x-0.5 group-hover:-translate-y-0.25 group-hover:rotate-6 group-hover:scale-110",
		d: "M23.922 16.997C23.061 18.492 18.063 22.02 12 22.02 5.937 22.02.939 18.492.078 16.997A.641.641 0 0 1 0 16.741v-2.869a.883.883 0 0 1 .053-.22c.372-.935 1.347-2.292 2.605-2.656.167-.429.414-1.055.644-1.517a10.098 10.098 0 0 1-.052-1.086c0-1.331.282-2.499 1.132-3.368.397-.406.89-.717 1.474-.952C7.255 2.937 9.248 1.98 11.978 1.98c2.731 0 4.767.957 6.166 2.093.584.235 1.077.546 1.474.952.85.869 1.132 2.037 1.132 3.368 0 .368-.014.733-.052 1.086.23.462.477 1.088.644 1.517 1.258.364 2.233 1.721 2.605 2.656a.841.841 0 0 1 .053.22v2.869a.641.641 0 0 1-.078.256Zm-11.75-5.992h-.344a4.359 4.359 0 0 1-.355.508c-.77.947-1.918 1.492-3.508 1.492-1.725 0-2.989-.359-3.782-1.259a2.137 2.137 0 0 1-.085-.104L4 11.746v6.585c1.435.779 4.514 2.179 8 2.179 3.486 0 6.565-1.4 8-2.179v-6.585l-.098-.104s-.033.045-.085.104c-.793.9-2.057 1.259-3.782 1.259-1.59 0-2.738-.545-3.508-1.492a4.359 4.359 0 0 1-.355-.508Zm2.328 3.25c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm-5 0c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm3.313-6.185c.136 1.057.403 1.913.878 2.497.442.544 1.134.938 2.344.938 1.573 0 2.292-.337 2.657-.751.384-.435.558-1.15.558-2.361 0-1.14-.243-1.847-.705-2.319-.477-.488-1.319-.862-2.824-1.025-1.487-.161-2.192.138-2.533.529-.269.307-.437.808-.438 1.578v.021c0 .265.021.562.063.893Zm-1.626 0c.042-.331.063-.628.063-.894v-.02c-.001-.77-.169-1.271-.438-1.578-.341-.391-1.046-.69-2.533-.529-1.505.163-2.347.537-2.824 1.025-.462.472-.705 1.179-.705 2.319 0 1.211.175 1.926.558 2.361.365.414 1.084.751 2.657.751 1.21 0 1.902-.394 2.344-.938.475-.584.742-1.44.878-2.497Z",
	},
	{
		name: "DeepSeek Harness",
		rule: "nonzero",
		splay: "rotate-6 group-hover:translate-x-1 group-hover:rotate-12",
		d: "M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45",
	},
] as const;

function AgentMarks() {
	return (
		<span className="inline-flex items-center gap-1.25 opacity-90" aria-hidden="true">
			{AGENTS.map((agent) => (
				<svg
					key={agent.name}
					className={cx(MARK, agent.splay)}
					viewBox="0 0 24 24"
					fill="currentColor"
					fillRule={agent.rule}
					clipRule={agent.rule}
				>
					<path d={agent.d} />
				</svg>
			))}
		</span>
	);
}

/**
 * "Copy for your agent": hands Plovent to a coding agent in one paste, whichever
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
					"group press relative isolate inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-corner ps-3.5 pe-4 font-sans text-small font-medium leading-none text-hero-ink frost-ghost hover:frost-ghost-hover",
					enter !== undefined && "enter",
				)}
				style={enter === undefined ? undefined : ({ "--d": enter } as CSSProperties)}
				type="button"
				data-plovent-no-autocapture={onCopy !== undefined || undefined}
				data-copied={state === "copied" || undefined}
				data-failed={state === "failed" || undefined}
				onPointerEnter={preload}
				onFocus={preload}
				onClick={(event) => void copy(event.currentTarget)}
			>
				<GlassLayer depth={8} dome={6} strength={18} blur={5} />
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
				<span className="sr-only">Copy a brief about Plovent for your coding agent</span>
			</button>
			<p className="sr-only" aria-live="polite">
				{status}
			</p>
		</>
	);
}
