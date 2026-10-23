import type { IconNode } from "lucide";
import { MorphIcon } from "morphicons/react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Label } from "./label.tsx";

/** Cells in dashed hairlines, as many to a row as fit: the stats' grid, for words. */
export function CellGrid({ children }: { children: ReactNode }) {
	return (
		<ol className="m-0 grid list-none grid-cols-cells border-s border-t border-dashed border-line-strong p-0">
			{children}
		</ol>
	);
}

/** A cell's glyph: a Lucide icon at rest, and the one it morphs to. */
export interface CellIcon {
	readonly rest: IconNode;
	readonly hover: IconNode;
}

/** How long the glyph shows its second face when the cell first comes into view. */
const WINK_MS = 1100;

/**
 * A cell's glyph, as principle-stash's career cards have theirs: drawn at rest
 * on the server, it morphs to its second icon while a real pointer is over the
 * cell, and once on its own when the cell first comes into view, unless a
 * pointer has it. morphicons honours reduced motion with `reducedMotion="user"`.
 */
function Glyph({ icon, held }: { icon: CellIcon; held: boolean }) {
	const ref = useRef<HTMLSpanElement>(null);
	const [wink, setWink] = useState(false);
	useEffect(() => {
		const node = ref.current;
		if (!node) return;
		let timer = 0;
		const seen = new IntersectionObserver(
			(entries) => {
				if (!entries.some((entry) => entry.isIntersecting)) return;
				seen.disconnect();
				setWink(true);
				timer = window.setTimeout(() => setWink(false), WINK_MS);
			},
			{ threshold: 0.8 },
		);
		seen.observe(node);
		return () => {
			seen.disconnect();
			clearTimeout(timer);
		};
	}, []);
	return (
		<span ref={ref} className="flex size-6 items-center text-accent-ink">
			<MorphIcon
				icon={held || wink ? icon.hover : icon.rest}
				size={22}
				strokeWidth={1.75}
				spring="snappy"
				reducedMotion="user"
			/>
		</span>
	);
}

/** One cell: a glyph or a label, a heading, what it means, and anything that follows it. */
export function Cell({
	label,
	icon,
	title,
	children,
	foot,
}: {
	label?: ReactNode;
	icon?: CellIcon;
	title: string;
	children: ReactNode;
	/** Under the text, at the cell's foot: a command, a link. */
	foot?: ReactNode;
}) {
	const [held, setHeld] = useState(false);
	return (
		<li
			className="grid grid-rows-cell gap-3 border-e border-b border-dashed border-line-strong p-6"
			// Hover is for real pointers: a tap leaves pointerenter stuck, and the glyph mid-morph.
			onPointerEnter={(event) => event.pointerType === "mouse" && setHeld(true)}
			onPointerLeave={() => setHeld(false)}
		>
			{icon ? <Glyph icon={icon} held={held} /> : label && <Label as="span">{label}</Label>}
			<h3 className="m-0 font-display text-cta font-medium leading-note tracking-head text-strong">
				{title}
			</h3>
			<div className="grid content-start gap-3 text-small text-pretty text-muted">{children}</div>
			{foot && <div className="flex min-w-0 flex-wrap items-center gap-3 pt-2">{foot}</div>}
		</li>
	);
}
