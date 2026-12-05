import { Fragment } from "react";

import { AgentCopy } from "../../../components/agent-copy.tsx";
import { CloudflareLogo } from "../../../components/cloudflare-logo.tsx";
import { ButtonList } from "../../../components/button.tsx";
import { Tweak } from "../../../components/tweak.tsx";
import { Box, Grid, Row, Text } from "@plovent/ui";
import { DashboardDemo } from "../../../components/dashboard-demo/dashboard-demo.tsx";
import { Frame } from "../../../components/frame.tsx";
import { HeroProduct } from "../../../components/hero-product.tsx";
import { SkyControls } from "../../../components/sky-controls.tsx";
import { WeatherHero } from "../../../components/weather-hero.tsx";
import { live } from "../../../lib/live/live.ts";

const HEADLINE = ["Growth,", "analytics,", "and", "self‑improving", "Cloudflare", "sites"];

/**
 * The hero: local weather, the pitch, and under it the product itself, the
 * dashboard filling with this visit's own events and showing what your agent
 * decided, cropped to the screen and faded out at its foot.
 */
export function Hero() {
	return (
		<Box
			as="section"
			effect="hero-veil"
			position="relative"
			isolate
			overflow="hidden"
			paddingX="gutter"
			paddingTop="hero-top"
			paddingBottom="hero-bottom"
			aria-labelledby="hero-title"
		>
			<WeatherHero />
			{/* Taps between the words fall through to the glass. */}
			<Grid
				columns="single"
				position="relative"
				marginX="auto"
				maxWidth="content"
				gap="2xl"
				passThrough
			>
				<Grid columns="single" alignContent="center" gap="xl" maxWidth="lede" passThrough>
					{/* The headline arrives word by word, 40ms apart: first view only. */}
					<Text as="h1" id="hero-title" variant="h1" tone="hero-ink">
						{HEADLINE.map((word, i) => (
							<Fragment key={word}>
								<Text display="inline-block" enter={60 + i * 40}>
									{word}
								</Text>
								{i < HEADLINE.length - 1 ? " " : ""}
							</Fragment>
						))}
					</Text>
					<Tweak slot="hero-lede" passThrough>
						{(variant) => (
							<Text as="p" variant="lede" tone="hero-copy" maxWidth="lede" enter={380}>
								{variant === 0
									? "One-click deploy analytics, errors, replays, flags and experiments, kept in your own Cloudflare account, where you and your agent can act on them."
									: "One-click deploy analytics, errors, replays, flags and experiments, kept in your own Cloudflare account, where your agent can act on them. As it just did here."}
							</Text>
						)}
					</Tweak>
				</Grid>
				{/* The actions, and the agent's way in, on one line where it fits; the install command is on /start and in the docs. */}
				<Row flexWrap alignItems="center" gap="m">
					<Tweak slot="hero-actions" passThrough>
						{(variant) => (
							<ButtonList
								enter={440}
								actions={[
									{
										label: "Sign in with Cloudflare",
										icon: <CloudflareLogo height={18} />,
										variant: "cloudflare",
										href: "/auth/cloudflare",
										ownEvent: true,
										onClick: (event) =>
											live.capture("cta_clicked", { cta: "hero_sign_in" }, event.currentTarget),
									},
									variant === 0
										? {
												label: "Read the docs",
												variant: "glass",
												href: "/docs",
												ownEvent: true,
												onClick: (event) =>
													live.capture("cta_clicked", { cta: "hero_docs" }, event.currentTarget),
											}
										: {
												label: "Take the tour",
												variant: "glass",
												href: "#features",
												ownEvent: true,
												onClick: (event) =>
													live.capture("cta_clicked", { cta: "hero_tour" }, event.currentTarget),
											},
								]}
							/>
						)}
					</Tweak>
					<AgentCopy
						enter={500}
						onCopy={(button) => live.capture("code_copied", { snippet: "agent_brief" }, button)}
					/>
				</Row>
				{/* The sky's dials, beside the headline: after the actions for a keyboard. */}
				<SkyControls />
				<HeroProduct
					id="dashboard"
					label="The dashboard, with sample data and your own events"
					enter={520}
				>
					<Frame>
						<DashboardDemo />
					</Frame>
				</HeroProduct>
			</Grid>
		</Box>
	);
}
