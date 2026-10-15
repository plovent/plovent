import { BuiltBy } from "../../../components/built-by.tsx";
import { Logo, WeatherCredit } from "../../../components/logo.tsx";
import { PrivacyLinks } from "../../../components/privacy.tsx";
import { Box, Row } from "../../../components/ui/box.tsx";
import { Text } from "../../../components/ui/text.tsx";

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
					</Box>
					<PrivacyLinks />
				</Row>
			</Row>
		</Box>
	);
}
