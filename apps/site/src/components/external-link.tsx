/**
 * A link in running text to a page elsewhere: opened in a new tab, so the
 * page here keeps its place, and said so, by an arrow and to a screen reader.
 */

import { ArrowUpRightIcon } from "@phosphor-icons/react/ssr";
import type { ReactNode } from "react";

export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			className="inline-flex items-baseline gap-0.5 underline decoration-current/40 underline-offset-2 transition-colors duration-150 ease-gentle hover:decoration-current"
		>
			{children}
			<ArrowUpRightIcon size={12} weight="bold" className="self-center" aria-hidden="true" />
			<span className="sr-only"> (in a new tab)</span>
		</a>
	);
}
