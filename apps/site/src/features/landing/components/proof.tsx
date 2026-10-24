import { ProofSites } from "../../../components/proof-sites.tsx";
import { Tweak } from "../../../components/tweak.tsx";
import { Box, Row } from "../../../components/ui/box.tsx";
import { Text } from "../../../components/ui/text.tsx";
import { live } from "../../../lib/live/live.ts";

/** Right under the hero: the sites Plovent runs on today. */
export function Proof() {
	return (
		<Box as="section" paddingX="gutter" paddingY="2xl" borderTop="dashed" aria-label="Running on">
			<Row marginX="auto" maxWidth="content" flexWrap alignItems="center" gapX="2xl" gapY="m">
				<Text variant="small" tone="muted">
					Running on
				</Text>
				<ProofSites
					onVisit={(site, link) => live.capture("proof_clicked", { site }, link)}
					thisPage={
						<Tweak slot="proof-this-page" as="span" inline>
							{(variant, { seconds }) =>
								variant === 0 ? "and this page" : `and this page, drawn for you in ${seconds} s`
							}
						</Tweak>
					}
				/>
			</Row>
		</Box>
	);
}
