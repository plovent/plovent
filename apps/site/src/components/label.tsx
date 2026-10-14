import type { CSSProperties, ReactNode } from "react";

import { cx } from "../lib/cx.ts";

const TONES = {
	muted: "text-muted",
	accent: "text-accent-ink",
} as const;

const SIZES = {
	label: "text-label",
	micro: "text-micro",
} as const;

interface LabelProps {
	children: ReactNode;
	as?: "p" | "span" | "small";
	tone?: keyof typeof TONES;
	size?: keyof typeof SIZES;
	/** A glowing accent dot before it, as the hero's eyebrow has. */
	dot?: boolean;
	/** Arrives on first view after this many ms (see the `enter` utility). */
	enter?: number;
}

/** A mono, uppercase label: cloudflare.com's small caps for sections, stats and pipes. */
export function Label({
	children,
	as: Tag = "p",
	tone = "muted",
	size = "label",
	dot = false,
	enter,
}: LabelProps) {
	return (
		<Tag
			className={cx(
				"m-0 font-mono font-medium uppercase leading-label tracking-label",
				SIZES[size],
				TONES[tone],
				dot &&
					"inline-flex items-center gap-2.5 before:size-2 before:rounded-full before:bg-accent before:shadow-glow",
				enter !== undefined && "enter",
			)}
			style={enter === undefined ? undefined : ({ "--d": enter } as CSSProperties)}
		>
			{children}
		</Tag>
	);
}
