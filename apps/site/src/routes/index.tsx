import { createFileRoute } from "@tanstack/react-router";
import { useEffect } from "react";

import { Frame } from "../components/frame.tsx";
import { Label } from "../components/label.tsx";
import { SiteNav } from "../components/site-nav.tsx";
import { Box, Grid } from "../components/ui/box.tsx";
import { Text } from "../components/ui/text.tsx";
import { DashboardDemo } from "../features/dashboard-demo/components/dashboard-demo.tsx";
import { EventToasts } from "../features/landing/components/event-toasts.tsx";
import { Facts } from "../features/landing/components/facts.tsx";
import { Footer } from "../features/landing/components/footer.tsx";
import { Hero } from "../features/landing/components/hero.tsx";
import { useEngagement } from "../features/landing/use-engagement.ts";
import { live } from "../lib/live/live.ts";

export const Route = createFileRoute("/")({
	// ?figure=gauge puts the rain gauge where the pipeline panel is, to compare the two.
	validateSearch: (search: Record<string, unknown>): { figure?: "gauge" } =>
		search.figure === "gauge" ? { figure: "gauge" } : {},
	component: Landing,
});

function Landing() {
	const { figure } = Route.useSearch();
	// The page's own analytics: the real browser client, loaded after first paint.
	useEffect(() => {
		void live.start();
	}, []);
	useEngagement();

	return (
		<>
			<SiteNav onDeploy={(link) => live.capture("cta_clicked", { cta: "nav_deploy" }, link)} />
			{/* What the nav and the toasts refract: a sibling of both, never an ancestor. */}
			<Box id="page">
				<Box as="main" id="top">
					<Hero figure={figure} />
					<Box
						as="section"
						id="dashboard"
						scrollMarginTop="nav"
						paddingX="gutter"
						paddingTop="4xl"
						paddingBottom="5xl"
						aria-labelledby="demo-title"
					>
						<Box marginX="auto" maxWidth="content">
							<Grid columns="section" alignItems="end" gapX="3xl" gapY="l" marginBottom="2xl">
								<Grid gap="l">
									<Label>The dashboard</Label>
									<Text as="h2" id="demo-title" variant="h2" tone="strong">
										Your visit, landing in the table.
									</Text>
								</Grid>
								<Text as="p" tone="muted" wrap="pretty">
									An example project with your own events mixed in, built on Kumo, the component
									library Cloudflare&apos;s dashboard uses.{" "}
									<Text as="strong" weight="medium" tone="ink">
										Events become readable at the next roll, so a number is up to five minutes
										behind. Here a roll is twenty seconds.
									</Text>
								</Text>
							</Grid>
							<Frame>
								<DashboardDemo />
							</Frame>
							<Box marginTop="3xl">
								<Facts />
							</Box>
						</Box>
					</Box>
				</Box>
				<Footer />
			</Box>
			<EventToasts />
		</>
	);
}
