import { Cell, CellGrid } from "../../../components/cells.tsx";
import { Section } from "../../../components/section.tsx";
import { Text } from "../../../components/ui/text.tsx";

/** Where the data lives, and what visitors are asked before any of it is kept. */
export function YourData() {
	return (
		<Section id="data" title="Your data">
			<CellGrid>
				<Cell title="Iceberg tables in your R2">
					<Text as="p">
						Events land as Apache Iceberg tables in your own bucket. Query them with R2 SQL, DuckDB
						or Spark without asking anyone, and keep them if you stop using Plovent.
					</Text>
				</Cell>
				<Cell title="Kept where you choose">
					<Text as="p">
						The tables are placed near the region you pick: the EU, the US, Asia-Pacific or Oceania.
						Pick the EU or the US and everything else, people, flags and tokens, stays inside that
						jurisdiction.
					</Text>
				</Cell>
				<Cell title="Fewer cookie banners">
					<Text as="p">
						Before consent, visits are counted without cookies, by a hash whose salt is deleted each
						day. The prompt shows only where the visitor&apos;s country requires one, and the
						privacy notice is written from your real settings.
					</Text>
				</Cell>
			</CellGrid>
		</Section>
	);
}
