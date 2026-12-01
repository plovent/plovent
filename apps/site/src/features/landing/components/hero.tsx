import { Fragment } from "react";

import { AgentCopy } from "../../../components/agent-copy.tsx";
import { CloudflareLogo } from "../../../components/cloudflare-logo.tsx";
import { ButtonList } from "../../../components/button.tsx";
import { Tweak } from "../../../components/tweak.tsx";
import { Box, Grid, Row, Text } from "@plovent/ui";
import { WeatherHero } from "../../../components/weather-hero.tsx";
import { live } from "../../../lib/live/live.ts";
import { MiniRack } from "../rack/mini-rack.tsx";

const HEADLINE = ["Growth,", "analytics,", "and", "self‑improving", "Cloudflare", "sites"];

/** The hero: local weather, the pitch on the left, and the mini rack on the glass. */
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
				columns="hero"
				marginX="auto"
				maxWidth="content"
				alignItems="center"
				gap="hero"
				passThrough
			>
				<Grid columns="single" alignContent="center" gap="xl" passThrough>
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
												label: "See it live",
												variant: "glass",
												href: "#dashboard",
												ownEvent: true,
												onClick: (event) =>
													live.capture("cta_clicked", { cta: "hero_live" }, event.currentTarget),
											},
								]}
							/>
						)}
					</Tweak>
					{/* The agent's way in; the install command is on /start and in the docs. */}
					<Row>
						<AgentCopy
							enter={500}
							onCopy={(button) => live.capture("code_copied", { snippet: "agent_brief" }, button)}
						/>
					</Row>
				</Grid>
				<MiniRack />
			</Grid>
		</Box>
	);
}
