import { CloudIcon } from "@phosphor-icons/react/ssr";
import { Fragment } from "react";

import { AgentCopy } from "../../../components/agent-copy.tsx";
import { ButtonList } from "../../../components/button.tsx";
import { CopyCommand } from "../../../components/copy-command.tsx";
import { Droplet } from "../../../components/droplet.tsx";
import { Label } from "../../../components/label.tsx";
import { Box, Grid, Row } from "../../../components/ui/box.tsx";
import { Text } from "../../../components/ui/text.tsx";
import { WeatherHero } from "../../../components/weather-hero.tsx";
import { live } from "../../../lib/live/live.ts";
import { MiniRack } from "../rack/mini-rack.tsx";

const HEADLINE = ["The", "missing", "context", "layer", "for", "Cloudflare."];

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
				<Grid alignContent="center" gap="xl" passThrough>
					<Label tone="accent" dot enter={0}>
						Analytics, errors, replays, flags and experiments
					</Label>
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
					<Text as="p" variant="lede" tone="hero-copy" maxWidth="lede" enter={380}>
						Who visits, what they do, what broke and whether the last change worked, kept in your
						own account where you and your agent can act on it. Today, a site you understand; next,
						one that improves itself.
					</Text>
					<ButtonList
						enter={440}
						actions={[
							{
								label: "Sign in with Cloudflare",
								icon: (
									<CloudIcon
										size={22}
										weight="fill"
										className="text-cloudflare-button-rim"
										aria-hidden="true"
									/>
								),
								variant: "cloudflare",
								href: "/auth/cloudflare",
								onClick: (event) =>
									live.capture("cta_clicked", { cta: "hero_sign_in" }, event.currentTarget),
							},
							{
								label: "Read the docs",
								variant: "glass",
								href: "/docs",
								onClick: (event) =>
									live.capture("cta_clicked", { cta: "hero_docs" }, event.currentTarget),
							},
						]}
					/>
					<Row flexWrap alignItems="center" gap="m">
						<AgentCopy
							enter={500}
							onCopy={(button) => live.capture("code_copied", { snippet: "agent_brief" }, button)}
						/>
						<CopyCommand
							command="pnpm add -D @plovent/vite"
							enter={520}
							onCopy={(button) => live.capture("code_copied", { snippet: "install" }, button)}
						/>
					</Row>
					<Text as="p" variant="small" tone="hero-copy" maxWidth="hint" enter={560}>
						<Row as="span" alignItems="start" gap="s">
							<Box as="span" marginTop="2xs">
								<Droplet stage="recorded" size="xl" />
							</Box>
							<Text>
								Tap the glass. Each tap is an event, and its droplet changes colour as it moves
								through the pipeline.
							</Text>
						</Row>
					</Text>
				</Grid>
				<MiniRack />
			</Grid>
		</Box>
	);
}
