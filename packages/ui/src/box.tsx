import type { AriaAttributes, CSSProperties, ElementType, ReactNode, Ref } from "react";

import { cx } from "./cx.ts";

/**
 * Spacing by intent, and the class suffix each name writes: the scale is the
 * --spacing-space-<name> tokens in styles/theme.css, the rest the page's own
 * layout tokens. Box's gap, padding and margin take these and nothing else,
 * never pixels.
 */
export const SPACE = {
	none: "space-none",
	px: "px",
	"2xs": "space-2xs",
	xs: "space-xs",
	s: "space-s",
	m: "space-m",
	l: "space-l",
	xl: "space-xl",
	"2xl": "space-2xl",
	"3xl": "space-3xl",
	"4xl": "space-4xl",
	"5xl": "space-5xl",
	/** The page's side margin. */
	gutter: "gutter",
	/** The fixed nav's height. */
	nav: "nav",
	/** The hero's breathing room: between its columns, above, and below. */
	hero: "hero",
	"hero-top": "hero-top",
	"hero-bottom": "hero-bottom",
} as const;
export type Spacing = keyof typeof SPACE;

/**
 * The spacing props and the class prefix each writes. Their classes are composed
 * from the props, so styles/primitives.css generates them with @source inline();
 * box.test.ts holds that list and this one together.
 */
export const SPACING_PROPS = {
	gap: "gap",
	gapX: "gap-x",
	gapY: "gap-y",
	padding: "p",
	paddingX: "px",
	paddingY: "py",
	paddingTop: "pt",
	paddingBottom: "pb",
	paddingStart: "ps",
	paddingEnd: "pe",
	marginTop: "mt",
	marginBottom: "mb",
} as const;

type SpacingProps = { [K in keyof typeof SPACING_PROPS]?: Spacing };

const DISPLAY = {
	block: "block",
	flex: "flex",
	"inline-flex": "inline-flex",
	grid: "grid",
	"inline-block": "inline-block",
	/** No box of its own: its children lay out as the parent's. */
	contents: "contents",
} as const;
const DIRECTION = { row: "flex-row", column: "flex-col" } as const;
const ALIGN_ITEMS = {
	start: "items-start",
	center: "items-center",
	end: "items-end",
	baseline: "items-baseline",
	stretch: "items-stretch",
} as const;
const JUSTIFY = {
	start: "justify-start",
	center: "justify-center",
	end: "justify-end",
	between: "justify-between",
} as const;
const ALIGN_CONTENT = { start: "content-start", center: "content-center" } as const;
/** Grid presets: each knows where it stacks to one column (styles/primitives.css). */
const COLUMNS = {
	hero: "grid-cols-hero",
	section: "grid-cols-section",
	single: "grid-cols-single",
} as const;
const MAX_WIDTH = {
	content: "max-w-content",
	lede: "max-w-lede",
	hint: "max-w-hint",
	measure: "max-w-measure",
	full: "max-w-full",
} as const;
const OVERFLOW = { hidden: "overflow-hidden", visible: "overflow-visible" } as const;
/** Text colour, inherited by what is inside. */
export const TONE = {
	ink: "text-ink",
	strong: "text-strong",
	muted: "text-muted",
	accent: "text-accent",
	"accent-ink": "text-accent-ink",
	"hero-ink": "text-hero-ink",
	"hero-copy": "text-hero-copy",
	prop: "text-prop",
	good: "text-good",
} as const;
/** Named treatments that one utility can't say: see styles/primitives.css and the CSS beside each. */
const EFFECT = {
	"hero-veil": "hero-veil",
	"hero-veil-centre": "hero-veil-centre",
	"hero-centre": "hero-centre",
	reveal: "reveal",
} as const;

type BoxElement =
	| "div"
	| "section"
	| "header"
	| "footer"
	| "main"
	| "nav"
	| "aside"
	| "article"
	| "figure"
	| "ul"
	| "ol"
	| "li"
	| "span"
	| "p";

export interface BoxProps
	extends SpacingProps, Pick<AriaAttributes, "aria-label" | "aria-labelledby" | "aria-live"> {
	/** The element, from a closed set: semantics without an open escape hatch. */
	as?: BoxElement;
	id?: string;
	ref?: Ref<HTMLElement>;
	children?: ReactNode;
	display?: keyof typeof DISPLAY;
	flexDirection?: keyof typeof DIRECTION;
	flexWrap?: boolean;
	alignItems?: keyof typeof ALIGN_ITEMS;
	justifyContent?: keyof typeof JUSTIFY;
	alignContent?: keyof typeof ALIGN_CONTENT;
	columns?: keyof typeof COLUMNS;
	/** Centres a box within its parent's width. */
	marginX?: "auto";
	/** Pushes a box to the end of its row. */
	marginStart?: "auto";
	maxWidth?: keyof typeof MAX_WIDTH;
	/** Takes its parent's whole width, up to `maxWidth`: a centred flex child otherwise shrinks to its content. */
	width?: "full";
	/** Lets a flex or grid child shrink below its content's width. */
	minWidth?: "0";
	/** A flex child that takes a row of its own. */
	basis?: "full";
	position?: "relative";
	/** Starts a stacking context, so layers inside stay inside. */
	isolate?: boolean;
	overflow?: keyof typeof OVERFLOW;
	/** Leaves room for the fixed nav when the page scrolls here. */
	scrollMarginTop?: "nav";
	borderTop?: "dashed";
	tone?: keyof typeof TONE;
	effect?: keyof typeof EFFECT;
	/** Clicks fall through the box to what is behind it; its children still take them. */
	passThrough?: boolean;
	/** Arrives on first view after this many ms (the `enter` utility). */
	enter?: number;
}

/**
 * The layout primitive: every prop is a design token, so a layout that is off the
 * scale or off the palette cannot be written. Features compose this, Row, Stack,
 * Grid and Text, never raw elements.
 */
export function Box({
	as = "div",
	id,
	ref,
	children,
	display,
	flexDirection,
	flexWrap,
	alignItems,
	justifyContent,
	alignContent,
	columns,
	marginX,
	marginStart,
	maxWidth,
	width,
	minWidth,
	basis,
	position,
	isolate,
	overflow,
	scrollMarginTop,
	borderTop,
	tone,
	effect,
	passThrough,
	enter,
	...rest
}: BoxProps) {
	const Tag = as as ElementType;
	const aria: AriaAttributes = {};
	const spacing: string[] = [];
	for (const [key, value] of Object.entries(rest)) {
		if (key in SPACING_PROPS) {
			if (value)
				spacing.push(
					`${SPACING_PROPS[key as keyof typeof SPACING_PROPS]}-${SPACE[value as Spacing]}`,
				);
		} else {
			Object.assign(aria, { [key]: value });
		}
	}
	return (
		<Tag
			id={id}
			ref={ref}
			{...aria}
			className={
				cx(
					display && DISPLAY[display],
					flexDirection && DIRECTION[flexDirection],
					flexWrap && "flex-wrap",
					alignItems && ALIGN_ITEMS[alignItems],
					justifyContent && JUSTIFY[justifyContent],
					alignContent && ALIGN_CONTENT[alignContent],
					columns && COLUMNS[columns],
					marginX && "mx-auto",
					marginStart && "ms-auto",
					maxWidth && MAX_WIDTH[maxWidth],
					width && "w-full",
					minWidth && "min-w-0",
					basis && "basis-full",
					position,
					isolate && "isolate",
					overflow && OVERFLOW[overflow],
					scrollMarginTop && "scroll-mt-nav",
					borderTop && "border-t border-dashed border-line-strong",
					tone && TONE[tone],
					effect && EFFECT[effect],
					passThrough && "pointer-events-none *:pointer-events-auto",
					enter !== undefined && "enter",
					...spacing,
				) || undefined
			}
			style={enter === undefined ? undefined : ({ "--d": enter } as CSSProperties)}
		>
			{children}
		</Tag>
	);
}

type PresetProps = Omit<BoxProps, "display" | "flexDirection" | "columns">;

/** Children side by side. */
export function Row(props: PresetProps) {
	return <Box {...props} display="flex" flexDirection="row" />;
}

/** Children one above the next. */
export function Stack(props: PresetProps) {
	return <Box {...props} display="flex" flexDirection="column" />;
}

/** Children on a grid: one column, or a preset that knows where it stacks. */
export function Grid(props: Omit<BoxProps, "display" | "flexDirection">) {
	return <Box {...props} display="grid" />;
}
