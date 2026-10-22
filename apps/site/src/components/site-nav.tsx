import { type ReactNode, useEffect, useState } from "react";

import { Button } from "./button.tsx";
import { GlassLayer } from "./glass-layer.tsx";
import { Logo } from "./logo.tsx";

const LINK =
	"text-hero-copy no-underline transition-colors duration-150 ease-gentle hover:text-accent-ink max-sm:hidden";

/**
 * The site's nav: transparent over the page's top, settling onto glass once the
 * page moves. The landing page and the docs share it.
 */
export function SiteNav({
	onDeploy,
	trailing,
}: {
	onDeploy?: (link: HTMLAnchorElement) => void;
	/** What ends the bar in place of the sign-in button: the sign-in flow's own account menu. */
	trailing?: ReactNode;
}) {
	const [scrolled, setScrolled] = useState(false);
	useEffect(() => {
		const onScroll = () => setScrolled(window.scrollY > 8);
		onScroll();
		window.addEventListener("scroll", onScroll, { passive: true });
		return () => window.removeEventListener("scroll", onScroll);
	}, []);
	return (
		<header
			className="nav-glass frost-glass fixed inset-x-0 top-0 z-20 isolate px-gutter pt-safe transition-shadow duration-200 ease-gentle data-scrolled:shadow-hairline"
			data-scrolled={scrolled || undefined}
		>
			{/* Firefox refracts the page under the bar live; Chromium refracts it, Safari frosts it. */}
			<GlassLayer radius={0} behind="#page" depth={12} strength={12} blur={8} />
			<div className="mx-auto flex min-h-nav max-w-content items-center gap-7">
				<Logo />
				<nav className="ms-auto flex items-center gap-6 text-small" aria-label="Site">
					<a className={LINK} href="/docs">
						Docs
					</a>
					<a className={LINK} href="/docs/posthog">
						Compatibility
					</a>
					{trailing ?? (
						<Button
							variant="glass"
							size="small"
							href="/start"
							onClick={(event) => onDeploy?.(event.currentTarget)}
						>
							Sign in
						</Button>
					)}
				</nav>
			</div>
		</header>
	);
}
