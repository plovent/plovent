import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { privacyNotice } from "virtual:plovent/privacy";

import { Label } from "../components/label.tsx";
import { ChoicesLink, ContactNotice, Notice } from "../components/privacy.tsx";
import { SiteNav } from "../components/site-nav.tsx";
import { Box, Stack } from "../components/ui/box.tsx";
import { Text } from "../components/ui/text.tsx";
import { Footer } from "../components/footer.tsx";

/**
 * The deployment's notice, written from how Plovent is set up for this site,
 * fetched on the server as the page renders. Null where the deployment can't
 * be reached: the page then links to the deployment's own copy.
 */
const loadNotice = createServerFn({ method: "GET" }).handler(() =>
	privacyNotice().catch(() => null),
);

export const Route = createFileRoute("/privacy")({
	// The loader in a chunk of its own, as the docs' is: it calls a server
	// function, and unsplit it would put that runtime in every page's bundle.
	codeSplitGroupings: [["loader"], ["component"]],
	loader: () => loadNotice(),
	head: () => ({
		meta: [
			{ title: "Privacy · Plovent" },
			{
				name: "description",
				content:
					"How this site measures its use: what is collected, the cookie, when you are asked, how long it is kept, and erasure; what happens to what you send through its feedback form; and what signing in with Cloudflare leaves with us.",
			},
		],
	}),
	component: Privacy,
});

function Privacy() {
	const notice = Route.useLoaderData();
	return (
		<>
			<SiteNav />
			{/* What the nav refracts, as on the landing page. */}
			<Box id="page">
				<Box as="main" paddingX="gutter" paddingTop="hero-top" paddingBottom="5xl">
					<Box marginX="auto" maxWidth="measure">
						<Stack as="header" gap="l" marginBottom="3xl">
							<Label>Privacy</Label>
							<Text as="h1" variant="h2" tone="strong">
								{notice?.title ?? "How this site measures its use"}
							</Text>
							<Text as="p" variant="lede" tone="muted" wrap="pretty">
								This notice is written by Plovent, the analytics on these pages, from how it is set
								up for this site, and changes when that does.
							</Text>
							<Text as="p" tone="muted" wrap="pretty">
								Accept or decline at any time with <ChoicesLink>your privacy choices</ChoicesLink>,
								here or at the foot of every page.
							</Text>
						</Stack>
						<Notice notice={notice ?? undefined} />
						<Box marginTop="3xl">
							<ContactNotice />
						</Box>
					</Box>
				</Box>
				<Footer />
			</Box>
		</>
	);
}
