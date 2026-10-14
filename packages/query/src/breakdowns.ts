/**
 * What a question is broken down by, as PostHog's `breakdowns` are
 * (`trends/breakdown.py` at `6e7cc9f`): one property, or up to three, each
 * value its text cut at 400 characters, an empty one none, a page cleaned
 * and a URL normalized where asked.
 *
 * A value of several parts is one text, its parts joined: so a value is
 * ranked, kept or made "other", and its line picked out again, as one of a
 * single part is. A part with no value is marked, and a value whose every
 * part has none is none, as a single part's is.
 */

import {
	expressionSql,
	type Property,
	propertyColumns,
	propertyText,
	type RowContext,
	type SqlExpression,
} from "./filters.ts";

/** One property broken down by: PostHog's `Breakdown`. */
export interface BreakdownPart {
	/** What it reads: a property, or with `sql`, none. */
	property?: Property;
	/** PostHog's `hogql` breakdown, in this API's SQL: an expression's value, as text. */
	sql?: SqlExpression;
	/**
	 * PostHog's `normalize_url`: a URL with its trailing `/`, `?` and `#`
	 * trimmed, and `/` where that leaves none.
	 */
	normalize_url?: boolean;
	/**
	 * PostHog's `breakdown_path_cleaning`: the project's path cleaning
	 * filters, each replaced in turn, before the URL is normalized.
	 */
	cleaning?: ReadonlyArray<{ regex: string; alias: string }>;
	/**
	 * PostHog's `histogram_bin_count`: the property as a number, in one of
	 * this many bins of equal width from the least value to the greatest,
	 * the last a hundredth wider; its value is the bin, `[from,to]`.
	 */
	bins?: number;
}

/** Between one part's value and the next's, in a value of several. */
export const PART_SEP = "\u001f";

/** A part with no value, in a value of several. */
export const PART_NONE = "\u001e";

/** A part's text, before it is normalized or cut: its property's, or its expression's. */
function partText(part: BreakdownPart, row: RowContext): string {
	if (part.sql) return `CAST((${expressionSql(part.sql, row.events, row.dialect)}) AS VARCHAR)`;
	if (!part.property) throw new Error("A breakdown's part reads a property or an expression");
	return propertyText(part.property, row);
}

/**
 * A part's value as PostHog's retention reads it (`retention/utils.py`'s
 * `breakdown_extract_expr`): its text, uncut; an empty one none.
 */
export function partValueSql(part: BreakdownPart, row: RowContext): string {
	return `nullif(${partText(part, row)}, '')`;
}

/** The events table's columns a part reads. */
export function partColumns(part: BreakdownPart, row: Pick<RowContext, "current">): string[] {
	if (part.sql) return part.sql.columns;
	return part.property ? propertyColumns(part.property, row) : [];
}

/** One part's value as SQL: its text, cleaned and normalized where asked, cut at 400; an empty one none. */
function partSql(part: BreakdownPart, row: RowContext): string {
	let text = partText(part, row);
	for (const rule of part.cleaning ?? [])
		text = row.dialect.replaceAll(text, rule.regex, rule.alias);
	if (part.normalize_url) {
		const trimmed = `rtrim(${text}, '/?#')`;
		text = `CASE WHEN ${trimmed} = '' THEN '/' ELSE ${trimmed} END`;
	}
	return `nullif(substr(${text}, 1, 400), '')`;
}

/**
 * A breakdown's value as SQL, over an events row: none where every part has
 * none. Several parts are joined by `PART_SEP`, `PART_NONE` standing for a
 * part with none; a value's own such characters are dropped.
 */
export function breakdownSql(parts: readonly BreakdownPart[], row: RowContext): string {
	if (parts.length === 1) return partSql(parts[0] as BreakdownPart, row);
	const values = parts.map((part) => partSql(part, row));
	const clean = (value: string) => `replace(replace(${value}, chr(30), ''), chr(31), '')`;
	const joined = values.map((value) => `coalesce(${clean(value)}, chr(30))`).join(", chr(31), ");
	return `CASE WHEN ${values.map((value) => `${value} IS NULL`).join(" AND ")} THEN NULL ELSE concat(${joined}) END`;
}

/**
 * Whether a value ranks after those whose every part has one, as PostHog
 * orders a value with a part that has none: as SQL, 1 or 0.
 */
export function partialSql(parts: readonly BreakdownPart[], value: string): string {
	return parts.length === 1 ? "0" : `CASE WHEN strpos(${value}, chr(30)) > 0 THEN 1 ELSE 0 END`;
}

/** A value's parts, as the answer lists them: null for a part with none. */
export function breakdownValues(value: string, count: number): Array<string | null> {
	if (count === 1) return [value];
	return value.split(PART_SEP).map((part) => (part === PART_NONE ? null : part));
}

/** The value of these parts, as the SQL makes it: null where every part has none. */
export function breakdownValue(values: ReadonlyArray<string | null>): string | null {
	if (values.every((value) => value === null)) return null;
	if (values.length === 1) return values[0] as string;
	return values.map((value) => value ?? PART_NONE).join(PART_SEP);
}

/** Whether a value has a part with none: it ranks after those that have one each. */
export function isPartial(value: string | null): boolean {
	return value !== null && value.includes(PART_NONE);
}

/** The properties a breakdown reads. */
export function breakdownProperties(parts: readonly BreakdownPart[] | undefined): Property[] {
	return (parts ?? []).flatMap((part) => (part.property ? [part.property] : []));
}

// ---------------------------------------------------------------------------
// Histograms: PostHog's `breakdown_histogram_bin_count` (`trends_query_builder.py`'s
// `_inner_breakdown_subquery` at `6e7cc9f`). Each part's least and greatest
// values over the rows are read first; a row's bin is the first whose
// bounds hold it, the bounds worked out as PostHog's are, so each lands
// where it does there. A bin's value is its index, padded, until the answer
// names it by its bounds (`binLabel`).

/** Whether any part is binned. */
export function hasBins(parts: readonly BreakdownPart[] | undefined): boolean {
	return (parts ?? []).some((part) => part.bins !== undefined);
}

/**
 * Each part's raw value, as columns of the rows: `b{i}`, a part's text as
 * its value is made; `h{i}`, a binned part's number, none where it is none.
 */
export function rawPartsSql(
	parts: readonly BreakdownPart[],
	row: RowContext,
): Array<{ sql: string; as: string }> {
	return parts.map((part, i) =>
		part.bins === undefined
			? { sql: partSql(part, row), as: `b${i}` }
			: { sql: `try_cast(${partText(part, row)} AS DOUBLE)`, as: `h${i}` },
	);
}

/** The least and greatest of each binned part, over the rows `rows`: one row. */
export function binRangeSql(parts: readonly BreakdownPart[], rows: string): string {
	const each = parts.flatMap((part, i) =>
		part.bins === undefined ? [] : [`min(h${i}) AS mn${i}`, `max(h${i}) AS mx${i}`],
	);
	return `SELECT ${each.join(", ")} FROM ${rows}`;
}

/** A bin's lower and upper bound, as SQL over the range's `m.`, as PostHog's `buckets`. */
function boundsSql(i: number, bins: number, bin: number): [string, string] {
	const width = `((m.mx${i} - m.mn${i}) / ${bins})`;
	const lower = `(${width} * ${bin} + m.mn${i})`;
	const upper = `(${width} * ${bin + 1} + m.mn${i}${bin + 1 === bins ? " + 0.01" : ""})`;
	return [lower, upper];
}

/** A bin's value, its index padded: what the answer names by its bounds. */
const binKey = (bin: number) => String(bin).padStart(4, "0");

/**
 * The value of rows whose binned parts are raw (`rawPartsSql`), their
 * ranges joined as `m.`: each binned part's bin, the first that holds it,
 * none where none does; the rest as they are.
 */
export function binnedValueSql(parts: readonly BreakdownPart[]): string {
	const values = parts.map((part, i) => {
		if (part.bins === undefined) return `b${i}`;
		const cases = Array.from({ length: part.bins }, (_, bin) => {
			const [lower, upper] = boundsSql(i, part.bins as number, bin);
			return `WHEN ${lower} <= h${i} AND h${i} < ${upper} THEN '${binKey(bin)}'`;
		});
		return `CASE ${cases.join(" ")} END`;
	});
	if (values.length === 1) return values[0] as string;
	const clean = (value: string) => `replace(replace(${value}, chr(30), ''), chr(31), '')`;
	const joined = values
		.map((value, i) => {
			const part = (parts[i] as BreakdownPart).bins === undefined ? clean(value) : value;
			return `coalesce(${part}, chr(30))`;
		})
		.join(", chr(31), ");
	return `CASE WHEN ${values.map((value) => `${value} IS NULL`).join(" AND ")} THEN NULL ELSE concat(${joined}) END`;
}

/**
 * A bin as the answer names it, `[from,to]`, from its part's least and
 * greatest values: its bounds as PostHog works them out, written as
 * ClickHouse writes a number.
 */
export function binLabel(min: number, max: number, bins: number, bin: number): string {
	const width = (max - min) / bins;
	const lower = width * bin + min;
	const upper = width * (bin + 1) + min + (bin + 1 === bins ? 0.01 : 0);
	return `[${numberText(lower)},${numberText(upper)}]`;
}

/** A number as ClickHouse's `toString` writes a Float64: its shortest form, `1e21` for `1e+21`. */
function numberText(value: number): string {
	return String(value).replace("e+", "e");
}

/** A bin's bounds, from its name: null for one that is not. */
export function binBounds(label: string): [number, number] | null {
	const match = /^\[([^,\]]+),([^,\]]+)\]$/.exec(label);
	if (!match) return null;
	const [lower, upper] = [Number(match[1]), Number(match[2])];
	return Number.isFinite(lower) && Number.isFinite(upper) ? [lower, upper] : null;
}

/** A bin's index, from its value as the SQL makes it. */
export function binIndex(key: string): number {
	return Number(key);
}
