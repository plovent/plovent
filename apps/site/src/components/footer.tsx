import { BuiltBy } from "./built-by.tsx";
import { Logo, WeatherCredit } from "./logo.tsx";
import { PrivacyLinks } from "./privacy.tsx";
import { Box, Row } from "./ui/box.tsx";
import { Text } from "./ui/text.tsx";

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
					plovent is independent and not affiliated with Cloudflare or PostHog.
					&ldquo;PostHog&rdquo; is a trademark of PostHog Inc., used to describe interoperability.
				</Text>
				<Text as="p" variant="small" maxWidth="measure">
					<Text as="i" upright tone="ink">
						plovent
					</Text>
					: Catalan for &ldquo;raining&rdquo;. Say PLOH-vent.
				</Text>
				{/* The credit closes the footer on a row of its own, the privacy links at its end. */}
				<Row basis="full" flexWrap alignItems="end" justifyContent="between" gapX="2xl" gapY="m">
					<Box>
						<BuiltBy />
						<WeatherCredit />
						<IconsCredit />
					</Box>
					<PrivacyLinks />
				</Row>
			</Row>
		</Box>
	);
}
