import { BuiltBy } from "./built-by.tsx";
import { Logo, WeatherCredit } from "./logo.tsx";
import { FeedbackLink } from "./feedback-prompt.tsx";
import { PrivacyLinks } from "./privacy.tsx";
import { Box, Row, Text } from "@plovent/ui";

/**
 * The install diagram's product icons are Cloudflare's, from its docs
 * (cloudflare-docs, src/icons), under CC BY 4.0, which asks for this credit.
 */
function IconsCredit() {
	return (
		<p className="text-small text-muted">
			Product icons by{" "}
			<a
				href="https://github.com/cloudflare/cloudflare-docs/tree/production/src/icons"
				className="hover:text-ink"
			>
				Cloudflare
			</a>
			,{" "}
			<a href="https://creativecommons.org/licenses/by/4.0/" className="hover:text-ink">
				CC BY 4.0
			</a>
		</p>
	);
}

/** Independence: whose the names and logos on these pages are. */
function MarksNotice() {
	return (
		<p className="text-small text-muted">
			Plovent is independent, and not affiliated with or endorsed by Cloudflare, PostHog or the
			other products named here, whose names and logos are their owners&apos; trademarks.
		</p>
	);
}

export function Footer() {
	return (
		<Box
			as="footer"
			borderTop="dashed"
			paddingX="gutter"
			paddingTop="xl"
			paddingBottom="4xl"
			tone="muted"
		>
			<Row
				marginX="auto"
				maxWidth="content"
				flexWrap
				alignItems="center"
				justifyContent="between"
				gapX="2xl"
				gapY="m"
			>
				<Logo size="small" />
				<Text as="p" variant="small" maxWidth="measure">
					<Text as="i" upright tone="ink">
						Plovent
					</Text>
					: Catalan for &ldquo;raining&rdquo;. Say PLOH-vent.
				</Text>
				{/* The credit closes the footer on a row of its own, the privacy links at its end. */}
				<Row basis="full" flexWrap alignItems="end" justifyContent="between" gapX="2xl" gapY="m">
					<Box>
						<BuiltBy />
						<WeatherCredit />
						<IconsCredit />
						<MarksNotice />
					</Box>
					<Row flexWrap alignItems="center" gapX="xl" gapY="s">
						<FeedbackLink />
						<PrivacyLinks />
					</Row>
				</Row>
			</Row>
		</Box>
	);
}
