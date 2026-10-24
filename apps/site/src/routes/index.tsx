import { createFileRoute } from "@tanstack/react-router";
import { useEffect } from "react";

import { Frame } from "../components/frame.tsx";
import { SiteNav } from "../components/site-nav.tsx";
import { TweakStatus } from "../components/tweak.tsx";
import { Box } from "../components/ui/box.tsx";
import { Text } from "../components/ui/text.tsx";
import { DashboardDemo } from "../features/dashboard-demo/components/dashboard-demo.tsx";
import { EventToasts } from "../features/landing/components/event-toasts.tsx";
import { Closing } from "../features/landing/components/closing.tsx";
import { Compare } from "../features/landing/components/compare.tsx";
import { CostCalculator } from "../features/landing/components/cost-calculator.tsx";
import { Facts } from "../features/landing/components/facts.tsx";
import { Features } from "../features/landing/components/features.tsx";
import { Footer } from "../components/footer.tsx";
import { Hero } from "../features/landing/components/hero.tsx";
import { Proof } from "../features/landing/components/proof.tsx";
import { Questions } from "../features/landing/components/questions.tsx";
import { YourData } from "../features/landing/components/your-data.tsx";
import { runAgent } from "../features/landing/tweaks.ts";
import { useEngagement } from "../features/landing/use-engagement.ts";
import { live } from "../lib/live/live.ts";

export const Route = createFileRoute("/")({
	component: Landing,
});

function Landing() {
	// The page's own analytics: the real browser client, loaded after first paint.
	useEffect(() => {
		void live.start();
	}, []);
	useEngagement();
	// Your agent, even where the rack is never drawn; the rack takes over once it is.
	useEffect(() => runAgent(), []);

	return (
		<>
			<SiteNav
				onDeploy={(link) => live.capture("cta_clicked", { cta: "nav_deploy" }, link)}
				onPricing={(link) => live.capture("cta_clicked", { cta: "nav_pricing" }, link)}
			/>
			{/* What the nav and the toasts refract: a sibling of both, never an ancestor. */}
			<Box id="page">
				<Box as="main" id="top">
					<Hero />
					<Proof />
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
							<Text as="h2" id="demo-title" visuallyHidden>
								The dashboard
							</Text>
							<Frame>
								<DashboardDemo />
							</Frame>
							<Box marginTop="3xl">
								<Facts />
							</Box>
						</Box>
					</Box>
					<Features />
					<CostCalculator />
					<Compare />
					<YourData />
					<Questions />
					<Closing />
				</Box>
				<Footer />
			</Box>
			<EventToasts />
			<TweakStatus />
		</>
	);
}
