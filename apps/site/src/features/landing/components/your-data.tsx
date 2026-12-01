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
						The prompt shows only where the visitor&apos;s country requires one. Before a yes,
						visits are counted without cookies and cut to what counting needs, and a no is never
						counted. Whether that counting needs consent too varies by country, so check what your
						site needs. The privacy notice is written from your real settings.
					</Text>
				</Cell>
			</CellGrid>
		</Section>
	);
}
