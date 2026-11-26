import { Box, Stack, Text } from "@plovent/ui";

import { ButtonList } from "./button.tsx";
import { Footer } from "./footer.tsx";
import { Label } from "./label.tsx";
import { SiteNav } from "./site-nav.tsx";

/** A page that says one thing and offers the way home: no page here, or one that broke. */
function Dead({ label, title, children }: { label: string; title: string; children: string }) {
	return (
		<>
			<SiteNav />
			{/* What the nav refracts, as on the landing page. */}
			<Box id="page">
				<Box as="main" paddingX="gutter" paddingTop="hero-top" paddingBottom="5xl">
					<Box marginX="auto" maxWidth="measure">
						<Stack gap="l">
							<Label>{label}</Label>
							<Text as="h1" variant="h2" tone="strong">
								{title}
							</Text>
							<Text as="p" variant="lede" tone="muted" wrap="pretty">
								{children}
							</Text>
							<ButtonList actions={[{ label: "Go home", variant: "primary", href: "/" }]} />
						</Stack>
					</Box>
				</Box>
				<Footer />
			</Box>
		</>
	);
}

/** No route matched: the root's 404, where the docs have their own. */
export function NotFound() {
	return (
		<Dead label="404" title="There's no page here">
			The address may be mistyped, or the page has moved.
		</Dead>
	);
}

/** A route threw as it loaded or rendered. */
export function Failed() {
	return (
		<Dead label="Error" title="This page didn't load">
			Something went wrong on our side. Try again in a moment.
		</Dead>
	);
}
