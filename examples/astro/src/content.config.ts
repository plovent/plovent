import { tableLoader } from "@plovent/astro/pages";
import { defineCollection } from "astro:content";
import rows from "./content/compare.json";

// Pages from a table (the `building-landing-pages` skill): a comparison a row, each held to what
// makes it worth a page before the build goes on — its own slug, headline and summary, words of
// its own (no two rows' text 0.8 alike), and out of search until a person reviewed it.
export const collections = {
	comparisons: defineCollection({
		loader: tableLoader({
			rows: () => rows,
			slug: (row) => row.tool,
			required: ["name", "summary", "verdict"],
			unique: ["tool", "headline", "summary"],
			text: (row) => `${row.headline} ${row.summary} ${row.verdict}`,
			reviewed: (row) => row.reviewed,
		}),
	}),
};
