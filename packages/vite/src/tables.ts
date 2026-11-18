/**
 * `@plovent/vite/tables`: pages from a table (the internal plan's F1),
 * held to what makes each worth a page. A route that makes a page a row (a
 * comparison per competitor, a page per city) is what Google's spam
 * policies call scaled content where its pages are "generated … without
 * adding value": the same text with a name swapped. Before any is built:
 *
 * - **Required fields**, each row's, not empty: what makes a row a page.
 * - **Unique fields**, each row's own: no two pages share a slug, a title, a
 *   heading, or whatever else the route says must differ.
 * - **No near duplicates**: each row's text (what its page says, as the
 *   route writes it) against every other's, as word shingles' Jaccard
 *   similarity (`@plovent/worker`'s `nearDuplicates`): from 0.6 a warning,
 *   from 0.8 a failure, both the route's to change.
 * - **Out of search until reviewed**: a row's page is indexable only where
 *   its `reviewed` says a person read it; every other is `noindex`.
 *
 * A failure throws (`TablePagesError`), so a build that prerenders the
 * route, or loads the table as an Astro content collection
 * (`tableLoader` of `@plovent/astro/pages`), stops with every problem said.
 *
 * ```ts
 * export const comparisons = tablePages(rows, {
 *   slug: (row) => row.tool,
 *   required: ["tool", "summary"],
 *   unique: ["tool", "headline"],
 *   text: (row) => `${row.headline} ${row.summary} ${row.verdict}`,
 *   reviewed: (row) => row.reviewed === true,
 * });
 * ```
 */

import { NEAR_DUPLICATE_FAIL, NEAR_DUPLICATE_WARN, nearDuplicates } from "@plovent/worker";

/** What a table's pages are held to. */
export interface TableOptions<Row> {
	/** A row's slug: its page's path segment, unique, lowercase letters, digits and hyphens. */
	readonly slug: (row: Row) => string;
	/** Fields each row has, not empty. */
	readonly required?: readonly (keyof Row & string)[];
	/** Fields each row has, not empty, and no two rows share. */
	readonly unique?: readonly (keyof Row & string)[];
	/** What a row's page says: the text its near duplicates are measured on. */
	readonly text: (row: Row) => string;
	/** Whether a person reviewed the row's page: indexable only then. None, and every page is `noindex`. */
	readonly reviewed?: (row: Row) => boolean;
	/**
	 * Where near duplicates warn and fail: 0.6 and 0.8 unless said; `false`
	 * measures none, which a route should say why it may.
	 */
	readonly nearDuplicates?: { readonly warn?: number; readonly fail?: number } | false;
	/** Where warnings are said: `console.warn` unless given (an Astro loader's logger). */
	readonly warn?: (message: string) => void;
}

/** A row's page. */
export interface TablePage<Row> {
	readonly slug: string;
	readonly row: Row;
	/** Whether search engines may index it: a reviewed row's alone. */
	readonly indexable: boolean;
}

/** A table whose pages may not be built: every problem found. */
export class TablePagesError extends Error {
	readonly problems: readonly string[];
	constructor(problems: readonly string[]) {
		super(
			`Plovent: these pages from a table are not built, as Google's spam policies would read them as scaled content:\n${problems.map((one) => `- ${one}`).join("\n")}`,
		);
		this.name = "TablePagesError";
		this.problems = problems;
	}
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/u;

const empty = (value: unknown) =>
	value === undefined ||
	value === null ||
	(typeof value === "string" && value.trim() === "") ||
	(Array.isArray(value) && value.length === 0);

/** A field's value as compared for uniqueness: text trimmed and lower-cased, anything else as JSON. */
const comparable = (value: unknown) =>
	typeof value === "string" ? value.trim().toLowerCase() : JSON.stringify(value);

/**
 * Each row's page, checked: required and unique fields, slugs, and near
 * duplicates. Throws `TablePagesError` naming every problem; warnings are
 * said and the pages made.
 */
export function tablePages<Row>(
	rows: readonly Row[],
	options: TableOptions<Row>,
): TablePage<Row>[] {
	const problems: string[] = [];
	const warn = options.warn ?? ((message: string) => console.warn(message));
	const slugs = rows.map((row) => options.slug(row));
	const label = (i: number) => `row ${i + 1} (${JSON.stringify(slugs[i] ?? "")})`;
	slugs.forEach((slug, i) => {
		if (typeof slug !== "string" || !SLUG.test(slug)) {
			problems.push(
				`${label(i)}: its slug is one path segment of lowercase letters, digits and inner hyphens`,
			);
		}
	});
	const required = [...new Set([...(options.required ?? []), ...(options.unique ?? [])])];
	rows.forEach((row, i) => {
		for (const field of required) {
			if (empty((row as Record<string, unknown>)[field])) {
				problems.push(`${label(i)}: \`${field}\` is required, and empty`);
			}
		}
	});
	for (const field of ["slug", ...(options.unique ?? [])]) {
		const seen = new Map<string, number>();
		rows.forEach((row, i) => {
			const value = field === "slug" ? slugs[i] : (row as Record<string, unknown>)[field];
			if (empty(value)) return;
			const key = comparable(value);
			const first = seen.get(key);
			if (first === undefined) seen.set(key, i);
			else
				problems.push(`${label(i)}: \`${field}\` is ${label(first)}'s too: each row's is its own`);
		});
	}
	if (options.nearDuplicates !== false) {
		const warnAt = options.nearDuplicates?.warn ?? NEAR_DUPLICATE_WARN;
		const failAt = options.nearDuplicates?.fail ?? NEAR_DUPLICATE_FAIL;
		const index = new Map(slugs.map((slug, i) => [String(i), i]));
		const found = nearDuplicates(
			rows.map((row, i) => ({ id: String(i), text: options.text(row) })),
			{ warn: warnAt, fail: failAt },
		);
		for (const pair of found) {
			const a = label(index.get(pair.a) as number);
			const b = label(index.get(pair.b) as number);
			const said = `${a} and ${b} say the same at ${pair.similarity} (word shingles' Jaccard similarity)`;
			if (pair.level === "fail") {
				problems.push(`${said}, from ${failAt} a failure: give each words of its own`);
			} else {
				warn(`Plovent: ${said}, from ${warnAt} a warning: these pages may read as made at scale`);
			}
		}
	}
	if (problems.length > 0) throw new TablePagesError(problems);
	return rows.map((row, i) => ({
		slug: slugs[i] as string,
		row,
		indexable: options.reviewed ? options.reviewed(row) : false,
	}));
}
