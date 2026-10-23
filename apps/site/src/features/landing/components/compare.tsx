import { CompareKey, CompareTable } from "../../../components/compare-table.tsx";
import { Section } from "../../../components/section.tsx";
import { Row } from "../../../components/ui/box.tsx";
import { Text } from "../../../components/ui/text.tsx";
import { READ as PRICES_READ } from "../pricing/prices.gen.ts";
import { READ, RIVALS, ROWS } from "../compare/compare.data.ts";

/** The latest day anything here was read from the rivals' own sites: the table's, and the calculator's prices. */
const UPDATED = [READ, ...Object.values(PRICES_READ)].sort().at(-1) ?? READ;
const day = (iso: string) =>
	new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", {
		day: "numeric",
		month: "long",
		year: "numeric",
		timeZone: "UTC",
	});

/** Plovent beside the hosted products, row by row, where it wins and where it doesn't. */
export function Compare() {
	return (
		<Section id="compare" title="Plovent beside PostHog, Amplitude, Mixpanel and Heap">
			<CompareTable
				caption="Plovent, self-deployed and hosted, compared with PostHog, Amplitude, Mixpanel and Heap"
				columns={RIVALS}
				rows={ROWS}
				ours={["Plovent", "Plovent Hosted"]}
			/>
			<Row marginTop="l" flexWrap alignItems="center" justifyContent="between" gapX="2xl" gapY="m">
				<CompareKey />
				<Text as="p" variant="small" tone="muted">
					Last updated from competitor sites {day(UPDATED)}
				</Text>
			</Row>
		</Section>
	);
}
