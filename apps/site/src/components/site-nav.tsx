import { type ReactNode, useEffect, useState } from "react";

import { Button } from "./button.tsx";
import { Logo } from "./logo.tsx";
import { ThemeToggle } from "./theme-toggle.tsx";
import { Tweak } from "./tweak.tsx";

const LINK =
	"text-hero-copy no-underline transition-colors duration-150 ease-gentle hover:text-accent-ink";

/**
 * The site's nav: transparent over the page's top, frosting over once the page
 * moves. The landing page and the docs share it. Its frost is a plain blur
 * (styles/components.css), as its button's is (GlassLayer).
 */
export function SiteNav({
	onDeploy,
	onPricing,
	trailing,
}: {
	onDeploy?: (link: HTMLAnchorElement) => void;
	/**
	 * On the landing page: the links are a slot your agent can change, and the
	 * change it makes there adds a Pricing link to the calculator.
	 */
	onPricing?: (link: HTMLAnchorElement) => void;
	/** What ends the bar in place of the sign-in button: the sign-in flow's own account menu. */
	trailing?: ReactNode;
}) {
	const [scrolled, setScrolled] = useState(false);
	useEffect(() => {
		const read = () => setScrolled(window.scrollY > 8);
		read();
		window.addEventListener("scroll", read, { passive: true });
		return () => window.removeEventListener("scroll", read);
	}, []);
	return (
		<header
			className="nav-glass frost-glass fixed inset-x-0 top-0 z-20 isolate px-gutter pt-safe transition-shadow duration-200 ease-gentle data-scrolled:shadow-hairline"
			data-scrolled={scrolled || undefined}
		>
			<div className="mx-auto flex min-h-nav max-w-content items-center gap-7">
				<Logo />
				<nav className="ms-auto flex items-center gap-6 text-small max-sm:gap-4" aria-label="Site">
					{onPricing ? (
						<Tweak slot="nav-pricing" as="span" inline note="below" align="end">
							{(variant) => (
								<span className="flex items-center gap-6 max-sm:gap-4">
									{variant !== 0 && (
										<a
											className={LINK}
											href="#cost"
											data-plovent-no-autocapture
											onClick={(event) => onPricing(event.currentTarget)}
										>
											Pricing
										</a>
									)}
									<a className={LINK} href="/docs">
										Docs
									</a>
								</span>
							)}
						</Tweak>
					) : (
						<a className={LINK} href="/docs">
							Docs
						</a>
					)}
					<ThemeToggle />
					{trailing ?? (
						<Button
							variant="glass"
							size="small"
							href="/start"
							ownEvent={onDeploy !== undefined}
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
