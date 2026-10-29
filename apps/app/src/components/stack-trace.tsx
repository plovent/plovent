/**
 * An exception as a trace reads: its type and message, then its frames, the
 * most recent first. The site's own frames are shown; a run of a library's
 * or the browser's folds to one line, opened on asking.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { useState } from "react";

import { type Frame, placeOf, type Thrown } from "../features/errors/exception.ts";

export function StackTrace({ exception }: { exception: Thrown }) {
	const [open, setOpen] = useState(false);
	// Runs of frames: the site's own one by one, the rest folded together.
	const runs: Array<{ own: boolean; frames: Frame[] }> = [];
	for (const frame of exception.frames) {
		const last = runs.at(-1);
		if (last && !last.own && !frame.inApp) last.frames.push(frame);
		else runs.push({ own: frame.inApp, frames: [frame] });
	}
	const folds = !open && exception.frames.some((frame) => frame.inApp);
	return (
		<div className="flex min-w-0 flex-col gap-3">
			<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
				<span className="font-mono text-sm font-semibold text-kumo-strong">{exception.type}</span>
				{exception.handled === false && <Badge variant="error">Unhandled</Badge>}
				<span className="w-full break-words text-sm text-kumo-default">{exception.message}</span>
			</div>
			{exception.frames.length === 0 ? (
				<span className="text-sm text-kumo-subtle">No stack trace came with it.</span>
			) : (
				<ol className="flex flex-col overflow-hidden rounded-lg border border-kumo-line font-mono text-xs">
					{runs.map((run, index) =>
						run.own || !folds ? (
							run.frames.map((frame, at) => (
								// Frames repeat, as recursion does: their place in the trace is their key.
								// oxlint-disable-next-line react/no-array-index-key
								<FrameRow key={`${index}-${at}`} frame={frame} />
							))
						) : (
							// oxlint-disable-next-line react/no-array-index-key
							<li key={index} className="border-b border-kumo-line last:border-b-0">
								<button
									type="button"
									className="w-full px-3 py-1.5 text-start text-kumo-subtle hover:bg-kumo-tint"
									onClick={() => setOpen(true)}
								>
									{run.frames.length === 1
										? "1 frame outside your code"
										: `${run.frames.length} frames outside your code`}
								</button>
							</li>
						),
					)}
				</ol>
			)}
		</div>
	);
}

function FrameRow({ frame }: { frame: Frame }) {
	const place = placeOf(frame);
	return (
		<li
			className={
				frame.inApp
					? "flex flex-col gap-0.5 border-b border-kumo-line px-3 py-2 last:border-b-0"
					: "flex flex-col gap-0.5 border-b border-kumo-line px-3 py-2 text-kumo-subtle last:border-b-0"
			}
		>
			<span className={frame.inApp ? "font-semibold text-kumo-strong" : undefined}>
				{frame.name}
			</span>
			{place && <span className="break-all text-kumo-subtle">{place}</span>}
		</li>
	);
}
