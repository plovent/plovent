import type { CSSProperties } from "react";

/**
 * Frosted glass as a layer under its host's content: the host's `frost-*` tint over
 * a plain blur of whatever is behind it, inside a rim (`glass-layer`, base.css). It
 * was @liquidglassjs's refracting lens, which in Chromium is an SVG filter rastered
 * again for every frame its backdrop moves: over half the landing page's frames came
 * late while it scrolled. The host must be positioned and isolate its stacking
 * (`relative isolate`), and must not fade with opacity or filter itself: that would
 * cut the layer off from its backdrop for the length of the fade. Fade the layer.
 */
export function GlassLayer({
	blur = 10,
}: {
	/** How far it blurs what is behind it, in pixels. */
	blur?: number;
}) {
	return (
		<span
			aria-hidden
			className="glass-layer"
			style={{ "--glass-blur": `${blur}px` } as CSSProperties}
		/>
	);
}
