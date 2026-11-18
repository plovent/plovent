/**
 * `@plovent/astro/pages`: landing pages and pages from a table in an Astro
 * site (the internal plan's F1, API.md §5.68).
 *
 * - **A landing page made without a merge**: the site's one landing route,
 *   `src/pages/lp/[slug].astro`, rendered on demand, reads its slug's page
 *   (`Astro.locals.plovent.landing(slug)`) and renders its sections with
 *   `<Sections>` (`@plovent/astro/components/Sections.astro`), each a section
 *   slot of the site's own, its props checked against the slot's schema as
 *   built (`landingSections`); its head says its title, canonical and
 *   `noindex` (`landingHead`).
 * - **Pages from a table**: `tableLoader` loads a table's rows as a content
 *   collection, each row held to its required and unique fields and to no
 *   near duplicates before the build goes on (`tablePages` of
 *   `@plovent/vite/tables`), its page out of search until a person reviewed
 *   it (`indexable` in each entry's data).
 *
 * ```ts
 * // src/content.config.ts
 * import { defineCollection } from "astro:content";
 * import { tableLoader } from "@plovent/astro/pages";
 * import rows from "./content/comparisons.json";
 *
 * export const collections = {
 *   comparisons: defineCollection({
 *     loader: tableLoader({
 *       rows: () => rows,
 *       slug: (row) => row.tool,
 *       unique: ["tool", "headline"],
 *       text: (row) => `${row.headline} ${row.summary}`,
 *       reviewed: (row) => row.reviewed === true,
 *     }),
 *   }),
 * };
 * ```
 */

import { type TableOptions, tablePages } from "@plovent/vite/tables";
import type { Loader } from "astro/loaders";

export {
	type LandingContent,
	type LandingHead,
	type LandingSection,
	landingHead,
	landingSections,
	type SkippedSection,
} from "@plovent/vite/pages";
export {
	type TableOptions,
	type TablePage,
	TablePagesError,
	tablePages,
} from "@plovent/vite/tables";
export { type LandingPage, landingSitemap, type PageIndexEntry } from "@plovent/worker";

/** What `tableLoader` loads: the rows, and what each is held to. */
export interface TableLoaderOptions<Row> extends Omit<TableOptions<Row>, "warn"> {
	/** The table's rows: a JSON file's, a sheet's, an API's. */
	readonly rows: () => readonly Row[] | Promise<readonly Row[]>;
}

/**
 * A content collection's loader for pages from a table: each row an entry,
 * its id its slug, its data the row with `slug` and `indexable` (a reviewed
 * row's alone) beside it. Throws, failing the build, where a row lacks a
 * required field, shares a unique one, or says what another says; warns
 * where two are near.
 */
export function tableLoader<Row extends Record<string, unknown>>(
	options: TableLoaderOptions<Row>,
): Loader {
	return {
		name: "plovent-table",
		load: async (context) => {
			const rows = await options.rows();
			const pages = tablePages(rows, {
				...options,
				warn: (message) => context.logger.warn(message),
			});
			context.store.clear();
			for (const page of pages) {
				const data = await context.parseData({
					id: page.slug,
					data: { ...page.row, slug: page.slug, indexable: page.indexable },
				});
				context.store.set({ id: page.slug, data, digest: context.generateDigest(data) });
			}
		},
	};
}
