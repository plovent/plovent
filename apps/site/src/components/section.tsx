import type { ReactNode } from "react";

import { Box, Text } from "@plovent/ui";

import { useReveal } from "../lib/use-reveal.ts";

/**
 * One of the landing page's sections, at the page's width. What it shows says
 * what it is, so its heading is for screen readers and the outline only.
 * `id` is where the nav and links can scroll to. What is in it arrives as it
 * is scrolled to, once (lib/use-reveal.ts).
 */
export function Section({
	id,
	title,
	children,
}: {
	id: string;
	/** The section's heading, read out but not shown. */
	title: string;
	children: ReactNode;
}) {
	const titleId = `${id}-title`;
	const reveal = useReveal();
	return (
		<Box
			as="section"
			id={id}
			scrollMarginTop="nav"
			paddingX="gutter"
			paddingTop="4xl"
			paddingBottom="4xl"
			aria-labelledby={titleId}
		>
			<Box ref={reveal} effect="reveal" marginX="auto" maxWidth="content">
				<Text as="h2" id={titleId} visuallyHidden>
					{title}
				</Text>
				{children}
			</Box>
		</Box>
	);
}
