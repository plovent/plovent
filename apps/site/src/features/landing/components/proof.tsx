import { ProofSites } from "../../../components/proof-sites.tsx";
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
				<ProofSites onVisit={(site, link) => live.capture("proof_clicked", { site }, link)} />
			</Row>
		</Box>
	);
}
