import type { ReactNode } from "react";

/**
 * cloudflare.com's blueprint motif: a dashed hairline frame with crosshair
 * corners, over the blueprint's dot grid.
 */
export function Frame({ children }: { children: ReactNode }) {
	return (
		<div className="frame bg-dots p-demo">
			<span className="frame-foot" aria-hidden="true" />
			{children}
		</div>
	);
}
