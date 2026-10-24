import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

import { cx } from "../lib/cx.ts";
import { tweaks, useLatestTweak, useTweak } from "../lib/tweaks.ts";
import { riseIn } from "./morph.tsx";

const NO_VARS: Readonly<Record<string, string>> = {};

/** Says each change your agent makes, for a screen reader: once on the page. */
export function TweakStatus() {
	const latest = useLatestTweak();
	return (
		<output className="sr-only">
			{latest ? `Your agent changed the page: ${latest.why}` : ""}
		</output>
	);
}

/** Your agent's swatch: the ring of lights on its box in the rack. */
export const AgentRing = () => (
	<svg className="size-3 flex-none" viewBox="0 0 12 12" aria-hidden="true">
		<circle cx="6" cy="6" r="4.2" fill="none" stroke="var(--agent-change)" strokeWidth="2.4" />
	</svg>
);

/**
 * A part of the page your agent can change. It draws the variant the agent has
 * put there (0 until then), and when a change arrives the new content rises in
 * and is boxed for a few seconds, with a note saying why and an undo; pointing
 * at it holds the box. It tells the page whether it is on screen, so changes
 * land where they can be seen. A slot with nothing in it yet counts as on screen
 * where it would be. A change never pulls the page up under the reader: a
 * shorter one keeps the slot's height. Variants are written no longer than the
 * page as written, so a change doesn't push it down either.
 */
export function Tweak({
	slot,
	as: Tag = "div",
	inline = false,
	note = "above",
	align = "start",
	passThrough = false,
	children,
}: {
	slot: string;
	/** `span` inside phrasing content, such as a paragraph. */
	as?: "div" | "span";
	inline?: boolean;
	/** Where the note sits: above the slot, or below it near the top of the screen. */
	note?: "above" | "below";
	/** Which edge the note lines up with: the end for a slot at the right of the screen. */
	align?: "start" | "end";
	/** Taps around the content fall through, as they do in the hero. */
	passThrough?: boolean;
	children: (variant: number, vars: Readonly<Record<string, string>>) => ReactNode;
}) {
	const ref = useRef<HTMLDivElement & HTMLSpanElement>(null);
	const content = useRef<HTMLDivElement & HTMLSpanElement>(null);
	const tweak = useTweak(slot);
	// Boxed from the moment a change arrives until its box has faded.
	const [boxed, setBoxed] = useState<number | null>(null);
	const [arrived, setArrived] = useState<number | undefined>(undefined);
	if (tweak?.at !== arrived) {
		setArrived(tweak?.at);
		setBoxed(tweak?.at ?? null);
	}

	// The content's height as last laid out, before a change replaces it.
	const height = useRef(0);
	useEffect(() => {
		const node = content.current;
		const wrapper = ref.current;
		if (!node || !wrapper) return;
		const measure = new ResizeObserver(() => {
			height.current = node.offsetHeight;
		});
		measure.observe(node);
		// A held height is for the moment of the change, not for a new width.
		const release = () => {
			wrapper.style.minHeight = "";
		};
		window.addEventListener("resize", release);
		return () => {
			measure.disconnect();
			window.removeEventListener("resize", release);
		};
	}, []);

	// The new content rises in: a change, or an undo. A change that is shorter
	// keeps the old height, so nothing below it moves; an undo lets it go.
	const shown = useRef(tweak?.at);
	const at = tweak?.at;
	useLayoutEffect(() => {
		if (shown.current === at) return;
		shown.current = at;
		const wrapper = ref.current;
		if (wrapper) wrapper.style.minHeight = at === undefined ? "" : `${height.current}px`;
		if (content.current) riseIn(content.current);
	}, [at]);

	useEffect(() => {
		const node = ref.current;
		if (!node) return;
		const watch = new IntersectionObserver(
			(entries) => {
				const entry = entries[entries.length - 1];
				if (!entry) return;
				const { width, height } = entry.boundingClientRect;
				tweaks.seen(
					slot,
					entry.isIntersecting && (entry.intersectionRatio >= 0.5 || width * height === 0),
				);
			},
			{ threshold: [0, 0.5] },
		);
		watch.observe(node);
		return () => {
			watch.disconnect();
			tweaks.seen(slot, false);
		};
	}, [slot]);

	const display = inline ? "inline-block" : "block";
	return (
		<Tag
			ref={ref}
			className={cx(
				"tweak relative",
				// The box hugs what changed, not the column it sits in.
				inline ? display : "block w-fit max-w-full",
				passThrough && "pointer-events-none",
			)}
		>
			<Tag ref={content} className={cx(display, passThrough && "pointer-events-auto")}>
				{children(tweak?.variant ?? 0, tweak?.vars ?? NO_VARS)}
			</Tag>
			{tweak && boxed === tweak.at && (
				<>
					<span className="tweak-box" aria-hidden="true" onAnimationEnd={() => setBoxed(null)} />
					<span
						className={cx(
							"tweak-note",
							note === "below" ? "top-full mt-3" : "bottom-full mb-3",
							align === "end" ? "end-0" : "start-0",
						)}
					>
						<AgentRing />
						<span className="min-w-0">
							<span className="text-muted">Your agent: </span>
							{tweak.why}
						</span>
						<button
							type="button"
							className="press flex-none cursor-pointer rounded-corner px-2 py-1 font-medium text-ink hover:bg-agent-change/10"
							onClick={() => tweaks.undo(slot)}
						>
							Undo
						</button>
					</span>
				</>
			)}
		</Tag>
	);
}
