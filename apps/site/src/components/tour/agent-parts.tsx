/**
 * The agent stop's pieces: the flag's ladder with your agent's ceiling on it,
 * an MCP session's transcript a block at a time, the change request it ends
 * on, and the changes your agent has made to this page. The stop's state is
 * the panel's (features/landing/tour/panels/agent.tsx); these draw it.
 */

import { Button } from "@cloudflare/kumo/components/button";
import type { ReactNode } from "react";

import { cx } from "@plovent/ui";
import { riseIn } from "../morph.tsx";
import { AgentRing } from "../tweak.tsx";

/** The stop's cards: one column, or the session beside the page's changes from a laptop's width. */
export function AgentGrid({ children }: { children: ReactNode }) {
	return <div className="grid min-w-0 grid-cols-1 gap-3 p-3 sm:p-4 lg:grid-cols-5">{children}</div>;
}

/** A cell of the grid: the wide side, or the narrow one. */
export function AgentCell({ wide, children }: { wide?: boolean; children: ReactNode }) {
	return (
		<div className={cx("flex min-w-0 flex-col gap-3", wide ? "lg:col-span-3" : "lg:col-span-2")}>
			{children}
		</div>
	);
}

/** The flag's rungs, those reached filled, with the line past which your agent must ask. */
export function AgentLadder({
	rungs,
	ceiling,
	reached,
}: {
	rungs: readonly number[];
	ceiling: number;
	reached: number;
}) {
	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<ol
				className="m-0 flex list-none items-stretch gap-1 p-0"
				aria-label={`Rollout at ${reached}%, your agent's ceiling ${ceiling}%`}
			>
				{rungs.map((rung) => (
					<li
						key={rung}
						className={cx(
							"flex flex-1 items-center justify-center rounded-corner border py-1 font-mono text-label tabular-nums transition-colors duration-300 ease-gentle",
							rung === reached
								? "border-agent-change bg-agent-change text-white"
								: rung < reached
									? "border-agent-change bg-agent-change/10 text-agent-change"
									: rung > ceiling
										? "border-dashed border-line-strong text-muted"
										: "border-line text-muted",
							rung > ceiling && "ms-3",
						)}
					>
						{rung}%
					</li>
				))}
			</ol>
			<div className="flex justify-between gap-2 text-label text-muted">
				<span>One rung at a time, 30 minutes apart</span>
				<span className="text-end">Past {ceiling}%: a person approves</span>
			</div>
		</div>
	);
}

export type Line =
	| { kind: "ask"; text: string }
	| { kind: "call"; tool: string; args: string; result: string; tone?: "ok" | "refused" }
	| { kind: "gap"; text: string }
	| { kind: "note"; text: string; tone: "ok" | "refused" };

/** A block rises in once, when it is added. */
const rise = (el: HTMLElement | null) => {
	if (el) riseIn(el, false);
};

/** A block of the session rises in, and its box scrolls to show it: the box, never the page. */
const arrive = (el: HTMLElement | null) => {
	if (!el) return;
	riseIn(el, false);
	const box = el.parentElement;
	if (!box) return;
	const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
	box.scrollTo({ top: box.scrollHeight, behavior: reduce ? "auto" : "smooth" });
};

/**
 * The session so far, scrolled to its newest line within its own box (never
 * the page), and whatever comes after it, the change request, at its foot.
 */
export function Transcript({ lines, children }: { lines: readonly Line[]; children?: ReactNode }) {
	return (
		<div
			className="flex h-96 flex-col gap-2 overflow-y-auto overscroll-contain rounded-corner border border-line bg-raised p-3 font-mono text-label leading-note"
			// oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region must take focus to be scrolled by keyboard
			tabIndex={0}
			role="log"
			aria-label="Your agent's MCP session"
		>
			{lines.map((line, i) => (
				// The script is fixed and only grows, so a line's place is its identity.
				// oxlint-disable-next-line react/no-array-index-key -- see above
				<div key={i} ref={arrive} className="min-w-0">
					<TranscriptLine line={line} />
				</div>
			))}
			{children}
		</div>
	);
}

function TranscriptLine({ line }: { line: Line }) {
	switch (line.kind) {
		case "ask":
			return (
				<p className="m-0 font-sans text-small text-strong">
					<span className="text-muted">You: </span>
					{line.text}
				</p>
			);
		case "gap":
			return (
				<p className="m-0 flex items-center gap-2 py-1 text-muted">
					<i className="h-px flex-1 border-t border-dashed border-line-strong" />
					{line.text}
					<i className="h-px flex-1 border-t border-dashed border-line-strong" />
				</p>
			);
		case "note":
			return (
				<p
					className={cx("m-0 font-sans text-small", line.tone === "ok" ? "text-good" : "text-bad")}
				>
					{line.text}
				</p>
			);
		case "call":
			return (
				<div className="flex min-w-0 flex-col gap-0.5">
					<p className="m-0 break-words">
						<span className="font-semibold text-agent-change">{line.tool}</span>{" "}
						<span className="text-muted">{line.args}</span>
					</p>
					<p
						className={cx(
							"m-0 border-s-2 ps-2 break-words",
							line.tone === "refused" ? "border-bad text-bad" : "border-line-strong text-ink",
						)}
					>
						{line.result}
					</p>
				</div>
			);
		default:
			return null;
	}
}

/** A change request waiting for a person: what it would do, why, and the two answers. */
export function ApprovalCard({
	what,
	why,
	onApprove,
	onDeny,
}: {
	what: string;
	why: string;
	onApprove: () => void;
	onDeny: () => void;
}) {
	return (
		<div
			ref={arrive}
			className="flex flex-col gap-2 rounded-corner border border-warn bg-warn-tint p-3 font-sans"
		>
			<p className="m-0 text-label font-medium text-warn">Approval requested</p>
			<p className="m-0 text-small text-strong">{what}</p>
			<p className="m-0 text-label text-muted text-pretty">Your agent: {why}</p>
			<div className="flex gap-2">
				<Button size="sm" variant="primary" data-plovent-no-autocapture onClick={onApprove}>
					Approve
				</Button>
				<Button size="sm" variant="secondary" data-plovent-no-autocapture onClick={onDeny}>
					Deny
				</Button>
			</div>
		</div>
	);
}

/** A button on the stop's own scale. */
export function AgentAction({ onClick, children }: { onClick: () => void; children: ReactNode }) {
	return (
		<button
			type="button"
			data-plovent-no-autocapture
			onClick={onClick}
			className="press inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-corner border border-line-strong px-3 py-1.5 text-small font-medium text-ink hover:bg-raised"
		>
			{children}
		</button>
	);
}

export interface PageChange {
	slot: string;
	why: string;
}

/** What your agent has changed on this page, newest first, each with its undo. */
export function PageChanges({
	changes,
	onUndo,
}: {
	changes: readonly PageChange[];
	onUndo: (slot: string) => void;
}) {
	if (!changes.length)
		return (
			<div className="grid min-h-40 place-items-center rounded-corner border border-dashed border-line p-4 text-center text-small text-muted text-pretty">
				Nothing yet. Your agent changes this page as you use it: tap the rack at the top, move the
				price calculator's sliders, or open a few questions. Each change shows up here, with its
				undo.
			</div>
		);
	return (
		<ul className="m-0 flex list-none flex-col p-0">
			{changes.map((change) => (
				<li
					key={change.slot}
					ref={rise}
					className="flex items-start gap-2.5 border-t border-line py-2.5 first:border-t-0 first:pt-0"
				>
					<span className="mt-1">
						<AgentRing />
					</span>
					<span className="flex min-w-0 flex-1 flex-col gap-0.5">
						<span className="text-small text-ink text-pretty">{upper(change.why)}</span>
						<span className="font-mono text-micro text-muted">slot {change.slot}</span>
					</span>
					<button
						type="button"
						data-plovent-no-autocapture
						onClick={() => onUndo(change.slot)}
						className="press flex-none cursor-pointer rounded-corner px-2 py-1 text-small font-medium text-ink hover:bg-agent-change/10"
					>
						Undo
					</button>
				</li>
			))}
		</ul>
	);
}

const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
