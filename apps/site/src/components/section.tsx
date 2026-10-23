import type { ReactNode } from "react";

import { Box } from "./ui/box.tsx";
import { Text } from "./ui/text.tsx";

/**
 * One of the landing page's sections, at the page's width. What it shows says
 * what it is, so its heading is for screen readers and the outline only.
 * `id` is where the nav and links can scroll to.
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
			<Box marginX="auto" maxWidth="content">
				<Text as="h2" id={titleId} visuallyHidden>
					{title}
				</Text>
				{children}
			</Box>
		</Box>
	);
}
