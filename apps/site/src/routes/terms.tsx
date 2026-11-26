import { createFileRoute } from "@tanstack/react-router";

import { Label } from "../components/label.tsx";
import { SiteNav } from "../components/site-nav.tsx";
import { TermsNotice } from "../components/terms.tsx";
import { Box, Stack, Text } from "@plovent/ui";
import { Footer } from "../components/footer.tsx";

/** When these terms last changed: shown at their head. */
const UPDATED = "26 November 2026";

export const Route = createFileRoute("/terms")({
	head: () => ({
		meta: [
			{ title: "Terms · Plovent" },
			{
				name: "description",
				content:
					"The terms for this website and its installer: what they cover, what signing in with Cloudflare lets the installer do, whose the deployment and its bill are, and what a beta comes without.",
			},
		],
	}),
	component: Terms,
});

function Terms() {
	return (
		<>
			<SiteNav />
			{/* What the nav refracts, as on the landing page. */}
			<Box id="page">
				<Box as="main" paddingX="gutter" paddingTop="hero-top" paddingBottom="5xl">
					<Box marginX="auto" maxWidth="measure">
						<Stack as="header" gap="l" marginBottom="3xl">
							<Label>Terms</Label>
							<Text as="h1" variant="h2" tone="strong">
								Terms for this site and its installer
							</Text>
							<Text as="p" variant="lede" tone="muted" wrap="pretty">
								Plovent is software you run in your own Cloudflare account. These terms cover this
								website and the installer on it, not the software, which has its licence.
							</Text>
							<Text as="p" tone="muted">
								Last changed {UPDATED}.
							</Text>
						</Stack>
						<TermsNotice />
					</Box>
				</Box>
				<Footer />
			</Box>
		</>
	);
}
