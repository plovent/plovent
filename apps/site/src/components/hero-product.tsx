import type { CSSProperties, ReactNode } from "react";

/**
 * The hero's product: a section of its own, so the page's engagement events
 * name it when it is seen, cropped to a screen and faded out at its foot, and
 * arriving after the headline.
 */
export function HeroProduct({
	id,
	label,
	enter,
	children,
}: {
	id: string;
	label: string;
	/** Arrives on first view after this many ms. */
	enter: number;
	children: ReactNode;
}) {
	return (
		<section
			id={id}
			aria-label={label}
			className="hero-product enter-materialize"
			style={{ "--d": enter } as CSSProperties}
		>
			{children}
		</section>
	);
}
