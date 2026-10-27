import type { CSSProperties, ReactNode } from "react";

import { cx } from "../../lib/cx.ts";
import { TONE } from "./box.tsx";

/** The type roles: each a bundle of family, size, weight, leading and tracking. */
const VARIANT = {
	h1: "font-display text-h1 font-medium leading-h1 tracking-head text-balance",
	h2: "font-display text-h2 font-medium leading-none tracking-head text-balance",
	lede: "text-lede text-pretty",
	body: "text-body",
	small: "text-small",
	/** Takes the size it sits in. */
	inherit: "",
} as const;

const WEIGHT = { normal: "font-normal", medium: "font-medium", semibold: "font-semibold" } as const;
const MAX_WIDTH = { lede: "max-w-lede", hint: "max-w-hint", measure: "max-w-measure" } as const;
const WRAP = {
	balance: "text-balance",
	pretty: "text-pretty",
	nowrap: "whitespace-nowrap",
} as const;
const DISPLAY = { block: "block", "inline-block": "inline-block" } as const;

type TextElement =
	| "p"
	| "span"
	| "h1"
	| "h2"
	| "h3"
	| "small"
	| "strong"
	| "b"
	| "i"
	| "em"
	| "figcaption";

interface TextProps {
	as?: TextElement;
	id?: string;
	children: ReactNode;
	variant?: keyof typeof VARIANT;
	tone?: keyof typeof TONE;
	weight?: keyof typeof WEIGHT;
	maxWidth?: keyof typeof MAX_WIDTH;
	wrap?: keyof typeof WRAP;
	display?: keyof typeof DISPLAY;
	/** Upright, for an <i> that marks a word rather than slanting it. */
	upright?: boolean;
	/** Figures of one width, for a number that changes in place. */
	tabular?: boolean;
	/** Read out, never shown: a heading that what follows it already says. */
	visuallyHidden?: boolean;
	/** Arrives on first view after this many ms (the `enter` utility). */
	enter?: number;
}

/** Text, in one of the theme's type roles. */
export function Text({
	as: Tag = "span",
	id,
	children,
	variant = "inherit",
	tone,
	weight,
	maxWidth,
	wrap,
	display,
	upright,
	tabular,
	visuallyHidden,
	enter,
}: TextProps) {
	return (
		<Tag
			id={id}
			className={
				cx(
					VARIANT[variant],
					tone && TONE[tone],
					weight && WEIGHT[weight],
					maxWidth && MAX_WIDTH[maxWidth],
					wrap && WRAP[wrap],
					display && DISPLAY[display],
					upright && "not-italic",
					tabular && "tabular-nums",
					visuallyHidden && "sr-only",
					enter !== undefined && "enter",
				) || undefined
			}
			style={enter === undefined ? undefined : ({ "--d": enter } as CSSProperties)}
		>
			{children}
		</Tag>
	);
}
