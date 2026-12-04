import type { CSSProperties } from "react";

import { LiquidGlass } from "@liquidglassjs/react";

/**
 * Frosted glass from @liquidglassjs/core, as a layer under its host's content: the
 * host's `frost-*` tint over a plain blur of whatever is behind it, inside the
 * library's rim. Not its refracting lens: in Chromium that is an SVG filter rastered
 * again for every frame its backdrop moves, which cost the landing page over half
 * its frames while scrolling. The library's "frost" mode is still that lens in
 * Chromium, so base.css sets the blur itself, in every browser. The host must be
 * positioned and isolate its stacking (`relative isolate`), and must not fade with
 * opacity or filter itself: that would cut the surface off from its backdrop for
 * the length of the fade.
 */
export function GlassLayer({
	square = false,
	blur = 5,
}: {
	/** Square, for a bar that runs edge to edge; otherwise the site's one corner. */
	square?: boolean;
	/** How strongly it frosts; the blur is twice this in pixels. */
	blur?: number;
}) {
	// The tint comes from --glass-frost-bg, which the host sets with a `frost-*` class.
	return (
		<LiquidGlass
			className="glass-layer"
			mode="frost"
			tint={0}
			radius={square ? 0 : CORNER}
			blur={blur}
			style={{ "--glass-blur": `${Math.max(6, blur * 2)}px` } as CSSProperties}
		/>
	);
}

/** The site's corner in pixels, as liquid glass takes it: theme.css's --radius-corner. */
export const CORNER = 6;
