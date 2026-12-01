import { Cell, CellGrid } from "../../../components/cells.tsx";
import { Section } from "../../../components/section.tsx";
import { Text } from "@plovent/ui";

/** Where the data lives, and what visitors are asked before any of it is kept. */
export function YourData() {
	return (
		<Section id="data" title="Your data">
			<CellGrid>
				<Cell title="Iceberg tables in your R2">
					<Text as="p">
						Your events, in your bucket. Query them with any engine, and keep them if you leave.
					</Text>
				</Cell>
				<Cell title="Kept where you choose">
					<Text as="p">
						EU, US, Asia-Pacific or Oceania. In the EU or US, people, flags and tokens stay there
						too.
					</Text>
				</Cell>
				<Cell title="Fewer cookie banners">
					<Text as="p">
						Asks only where the law does, and counts without cookies until then. Laws vary, so check
						yours.
					</Text>
				</Cell>
			</CellGrid>
		</Section>
	);
}
