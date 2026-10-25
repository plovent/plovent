import { ButtonList } from "../../../components/button.tsx";
import { CloudflareLogo } from "../../../components/cloudflare-logo.tsx";
import { Tweak } from "../../../components/tweak.tsx";
import { Box, Stack } from "../../../components/ui/box.tsx";
import { Text } from "../../../components/ui/text.tsx";
import { live } from "../../../lib/live/live.ts";

/** The page's last word: the same two ways in as the hero. */
export function Closing() {
	return (
		<Box
			as="section"
			id="get-started"
			scrollMarginTop="nav"
			paddingX="gutter"
			paddingTop="4xl"
			paddingBottom="5xl"
			aria-labelledby="closing-title"
		>
			<Stack marginX="auto" maxWidth="content" alignItems="start" gap="xl">
				<Tweak slot="closing-title">
					{(variant, { events }) => (
						<Text as="h2" id="closing-title" variant="h2" tone="strong" maxWidth="lede">
							{variant === 0
								? "See your own site the way this page sees you."
								: `You made ${events} events here. See your own site this way.`}
						</Text>
					)}
				</Tweak>
				<ButtonList
					actions={[
						{
							label: "Sign in with Cloudflare",
							icon: <CloudflareLogo height={18} />,
							variant: "cloudflare",
							href: "/auth/cloudflare",
							ownEvent: true,
							onClick: (event) =>
								live.capture("cta_clicked", { cta: "closing_sign_in" }, event.currentTarget),
						},
						{
							label: "Read the docs",
							variant: "primary",
							href: "/docs",
							ownEvent: true,
							onClick: (event) =>
								live.capture("cta_clicked", { cta: "closing_docs" }, event.currentTarget),
						},
					]}
				/>
			</Stack>
		</Box>
	);
}
