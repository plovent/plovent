import { BuiltBy } from "./built-by.tsx";
import { Logo } from "./logo.tsx";
import { FeedbackLink } from "./feedback-prompt.tsx";
import { FOOT_LINK, PrivacyLinks } from "./privacy.tsx";
import { Box, Row } from "@plovent/ui";

const LINK = "underline decoration-line-strong underline-offset-2 hover:text-ink";

/**
 * The fine print, in one paragraph: the name, the credits CC BY 4.0 asks for
 * (the sky's weather is MET Norway's; the install diagram's product icons are
 * Cloudflare's, from its docs, cloudflare-docs src/icons), and independence:
 * whose the names and logos on these pages are.
 */
function FinePrint() {
	return (
		<p className="basis-full text-small text-muted">
			<i className="not-italic text-ink">Plovent</i>: Catalan for &ldquo;raining&rdquo;, said
			PLOH-vent. Weather by{" "}
			<a href="https://www.met.no/en" className={LINK}>
				MET Norway
			</a>{" "}
			and product icons by{" "}
			<a
				href="https://github.com/cloudflare/cloudflare-docs/tree/production/src/icons"
				className={LINK}
			>
				Cloudflare
			</a>
			, under{" "}
			<a href="https://creativecommons.org/licenses/by/4.0/" className={LINK}>
				CC BY 4.0
			</a>
			. Plovent is independent, and not affiliated with or endorsed by Cloudflare, PostHog or the
			other products named here, whose names and logos are their owners&apos; trademarks.
		</p>
	);
}

/** The wordmark and who built it, the links, then the fine print under them. */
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
				<Row flexWrap alignItems="center" gapX="xl" gapY="s">
					<Logo size="small" />
					<BuiltBy />
				</Row>
				<Row flexWrap alignItems="center" gapX="xl" gapY="s">
					<a className={FOOT_LINK} href="/docs">
						Docs
					</a>
					<FeedbackLink />
					<PrivacyLinks />
				</Row>
				<FinePrint />
			</Row>
		</Box>
	);
}
