import { useState } from "react";

import { CompareKey, CompareTable } from "../../../components/compare-table.tsx";
import { DisclosureButton } from "../../../components/disclosure.tsx";
import { Section } from "../../../components/section.tsx";
import { Box, Row, Text } from "@plovent/ui";
import { live } from "../../../lib/live/live.ts";
import { READ as PRICES_READ } from "../../../lib/prices.gen.ts";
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

/** The rows shown before the table is opened: where your data lives, which sets Plovent apart. */
const FIRST = ROWS.filter((row) => row.group === ROWS[0]?.group);

/**
 * Plovent beside the hosted products, row by row, where it wins and where it
 * doesn't: where the data lives at first, the rest a click away, so the page
 * isn't two long comparisons in a row.
 */
export function Compare() {
	const [open, setOpen] = useState(false);
	return (
		<Section id="compare" title="Plovent beside PostHog, Amplitude, Mixpanel and Heap">
			<Box id="compare-rows">
				<CompareTable
					caption="Plovent, self-deployed and hosted, compared with PostHog, Amplitude, Mixpanel and Heap"
					columns={RIVALS}
					rows={open ? ROWS : FIRST}
					ours={["Plovent", "Plovent Hosted"]}
					soon={["Plovent Hosted"]}
				/>
			</Box>
			<Row marginTop="l">
				<DisclosureButton
					open={open}
					controls="compare-rows"
					onToggle={() => {
						if (!open) live.capture("comparison_opened");
						setOpen(!open);
					}}
				>
					{open ? "Hide" : "Show"} the full comparison
				</DisclosureButton>
			</Row>
			<Row marginTop="l" flexWrap alignItems="center" justifyContent="between" gapX="2xl" gapY="m">
				<CompareKey />
				<Text as="p" variant="small" tone="muted">
					Last updated from competitor sites {day(UPDATED)}
				</Text>
			</Row>
		</Section>
	);
}
