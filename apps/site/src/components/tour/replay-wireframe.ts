/**
 * A wireframe of the page as it is laid out now: its headings, text,
 * controls and pictures as boxes, measured from the page, in page
 * coordinates. What is fixed to the window (the nav) is kept apart, in
 * window coordinates, so the replay can hold it still while the page scrolls.
 * No text is read: only where things are and how big.
 */

export type BlockKind = "section" | "heading" | "text" | "control" | "media";

export interface Block {
	readonly kind: BlockKind;
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
	/** For text: how many lines it runs to. */
	readonly lines?: number;
}

export interface Wireframe {
	readonly width: number;
	readonly height: number;
	readonly blocks: readonly Block[];
	readonly fixed: readonly Block[];
}

const KINDS: ReadonlyArray<readonly [string, BlockKind]> = [
	["section, footer", "section"],
	["h1, h2, h3, h4", "heading"],
	["p, li, dd, dt, blockquote, figcaption, td, th", "text"],
	["a, button, summary, input, select, textarea, [role=tab]", "control"],
	["img, svg, canvas, video, pre", "media"],
];
const SELECTOR = KINDS.map(([selector]) => selector).join(", ");
const MAX_BLOCKS = 900;

const kindOf = (el: Element): BlockKind =>
	KINDS.find(([selector]) => el.matches(selector))?.[1] ?? "media";

/**
 * Measures the page. `hollow` is drawn as one box with nothing inside it: the
 * replay panel itself, which would otherwise draw itself drawing.
 */
export function captureWireframe(hollow: Element | null): Wireframe {
	const doc = document.documentElement;
	const scrollY = window.scrollY;
	const scrollX = window.scrollX;
	// Bars held to the window, as a nav is: fixed or sticky, and most of its width.
	// Toasts and popovers are fixed too, but come and go, so they stay out.
	const fixedRoots = [...document.querySelectorAll(".fixed, .sticky, header, nav")].filter((el) => {
		const position = getComputedStyle(el).position;
		if (position !== "fixed" && position !== "sticky") return false;
		return el.getBoundingClientRect().width > window.innerWidth * 0.6;
	});
	const blocks: Block[] = [];
	const fixed: Block[] = [];
	for (const el of document.body.querySelectorAll(SELECTOR)) {
		if (blocks.length + fixed.length >= MAX_BLOCKS) break;
		// Inside a picture or the panel, it is part of what is already drawn.
		if (el.parentElement?.closest("svg, pre")) continue;
		if (hollow && hollow !== el && hollow.contains(el)) continue;
		if (el.closest("[aria-hidden=true]") && kindOf(el) !== "media") continue;
		if ("checkVisibility" in el && !el.checkVisibility({ opacityProperty: true })) continue;
		const r = el.getBoundingClientRect();
		if (r.width < 4 || r.height < 4) continue;
		const kind = kindOf(el);
		// A link inside a line of text is part of the line.
		if (kind === "control" && el.tagName === "A" && el.parentElement?.closest("p, li, dd"))
			continue;
		const root = fixedRoots.find((fixedRoot) => fixedRoot.contains(el));
		const lineHeight =
			kind === "text" ? Number.parseFloat(getComputedStyle(el).lineHeight) || 22 : 0;
		const block: Block = {
			kind,
			x: r.left + (root ? 0 : scrollX),
			y: r.top + (root ? 0 : scrollY),
			w: r.width,
			h: r.height,
			...(kind === "text" ? { lines: Math.max(1, Math.round(r.height / lineHeight)) } : {}),
		};
		(root ? fixed : blocks).push(block);
	}
	if (hollow) {
		const r = hollow.getBoundingClientRect();
		blocks.push({
			kind: "media",
			x: r.left + scrollX,
			y: r.top + scrollY,
			w: r.width,
			h: r.height,
		});
	}
	return { width: doc.clientWidth, height: doc.scrollHeight, blocks, fixed };
}
