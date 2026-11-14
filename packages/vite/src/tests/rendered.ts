/**
 * What the browser renders a slot with from a page's bootstrap, for the
 * example sites' tests, which resolve no React of their own: their tests
 * import this by its path at run time.
 */

import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PloventProvider } from "../react.ts";
import { slotView } from "../slots.ts";

/**
 * What the browser renders a slot with from the page's bootstrap, where the
 * Worker swapped `shown` into it: the slot's component under a provider with
 * no view of its own, as a prerendered page has, given `shown` as the
 * swapped record's view. The markup hydration expects.
 */
export function renderedFrom<P extends object>(
	Slot: ComponentType<P>,
	props: P,
	shown: { flag: string; variant: string; value: unknown },
): string {
	return renderToStaticMarkup(
		createElement(PloventProvider, { bootstrap: slotView(shown) }, createElement(Slot, props)),
	);
}
