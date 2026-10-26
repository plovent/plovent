import { type ReactNode, useEffect } from "react";

import { Label } from "../../../components/label.tsx";
import { SiteNav } from "../../../components/site-nav.tsx";
import { SignOut } from "../../../components/start.tsx";
import { Box, Stack } from "../../../components/ui/box.tsx";
import { Text } from "../../../components/ui/text.tsx";
import { WeatherHero } from "../../../components/weather-hero.tsx";
import { live } from "../../../lib/live/live.ts";
import { Footer } from "../../../components/footer.tsx";
import type { Person } from "../journey.ts";

/**
 * Every screen of the flow: the landing page's weather and nav, a heading,
 * and the screen's panel under it. Signed in, the nav says who, and signs out.
 */
export function StartLayout({
	label,
	above,
	title,
	lede,
	person,
	wide,
	children,
}: {
	/** The eyebrow over the title, unless `above` takes its place; none where neither is given. */
	label?: string;
	/** In place of the label: the account switcher, on an account's screens. */
	above?: ReactNode;
	title: ReactNode;
	lede?: ReactNode;
	person?: Person;
	/** Shown between the heading and the panels, across the page's width: a diagram. */
	wide?: ReactNode;
	children: ReactNode;
}) {
	// The flow's own analytics: its pageviews make the sign-in funnel.
	useEffect(() => {
		void live.start();
	}, []);
	return (
		<>
			<SiteNav trailing={person ? <SignOut email={person.email} /> : undefined} />
			<Box id="page">
				<Box
					as="main"
					position="relative"
					isolate
					overflow="hidden"
					effect="hero-veil"
					paddingX="gutter"
					paddingTop="hero-top"
					paddingBottom="hero-bottom"
				>
					<WeatherHero titled={false} />
					<Stack gap="2xl" passThrough>
						<Stack marginX="auto" maxWidth="lede" width="full" gap="l">
							{above ? (
								<Stack enter={0}>{above}</Stack>
							) : (
								label && (
									<Label tone="accent" dot enter={0}>
										{label}
									</Label>
								)
							)}
							<Text as="h1" variant="h2" tone="hero-ink" enter={60}>
								{title}
							</Text>
							{lede && (
								<Text as="p" variant="lede" tone="hero-copy" enter={140}>
									{lede}
								</Text>
							)}
						</Stack>
						{wide && (
							// A block across the column, so the drawing takes the page's width, not its own.
							<Box enter={180}>
								<Box marginX="auto" maxWidth="content">
									{wide}
								</Box>
							</Box>
						)}
						<Stack marginX="auto" maxWidth="lede" width="full" gap="2xl" passThrough>
							{children}
						</Stack>
					</Stack>
				</Box>
				<Footer />
			</Box>
		</>
	);
}
