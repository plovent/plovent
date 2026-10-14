import { LiquidGlass, type LiquidGlassProps } from "@liquidglassjs/react";

/**
 * Liquid glass from @liquidglassjs/core, as a layer under its host's content.
 * Chromium refracts whatever is behind it; given `behind`, Firefox refracts that
 * element live; Safari frosts it. The host must be positioned and isolate its
 * stacking (`relative isolate`), and must not fade with opacity or filter itself:
 * that would cut the surface off from its backdrop for the length of the fade.
 */
export function GlassLayer(props: Omit<LiquidGlassProps, "className" | "children">) {
	// The tint comes from --glass-frost-bg, which the host sets with a `frost-*` class.
	return <LiquidGlass className="glass-layer" tint={0} {...props} />;
}
