/**
 * Identifiers as PostHog normalizes the names a source hands it, for table
 * folders and columns: its port of dlt's snake_case naming convention
 * (`products/warehouse_sources/backend/temporal/data_imports/naming_convention.py`
 * at `6e7cc9f`, MIT), which has to stay byte for byte what dlt produced,
 * since stored tables carry its names; and its renaming of columns that
 * collide once normalized (`pipelines/core/arrow_utils.py`,
 * `normalize_table_column_names`).
 *
 * Python reads `\d` as any Unicode decimal digit and `strip()` as Python's
 * whitespace, which is not JavaScript's `trim()`, so both are spelled out.
 * dlt's `max_length` shortening is left out: no PostHog caller passes it.
 */

const WHITESPACE =
	"\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const STRIP = new RegExp(`^[${WHITESPACE}]+|[${WHITESPACE}]+$`, "g");

/** dlt's reduced alphabet, applied before everything else is replaced. */
const REDUCED: Record<string, string> = { "+": "x", "-": "_", "*": "x", "@": "a", "|": "l" };

/** `str.strip()`: Python's whitespace, which takes U+0085 and U+001C–U+001F but not U+FEFF. */
export function pythonStrip(text: string): string {
	return text.replace(STRIP, "");
}

/** A name as a snake_case identifier (`NamingConvention.normalize_identifier`). */
export function normalizeIdentifier(identifier: string): string {
	if (identifier === null || identifier === undefined) throw new Error("`name` is None");
	const stripped = pythonStrip(identifier);
	if (stripped === "") throw new Error("`name` is empty or contains only whitespace");
	const reduced = stripped
		.replace(/[+\-*@|]/g, (char) => REDUCED[char] ?? char)
		.replace(/[^a-zA-Z\p{Nd}_]+/gu, "_");
	return toSnakeCase(reduced);
}

function toSnakeCase(identifier: string): string {
	let out = identifier
		.replace(/([^_])([A-Z][a-z]+)/gu, "$1_$2")
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.toLowerCase();
	if (/^\p{Nd}/u.test(out)) out = `_${out}`;
	// Each trailing underscore becomes an x, so `name_` and `name` stay apart.
	const trimmed = out.replace(/_+$/, "");
	out = trimmed + "x".repeat(out.length - trimmed.length);
	return out.replace(/__+/g, "_");
}

/**
 * A table's column names, normalized, a column whose name collides with
 * another's prefixed with underscores until it doesn't
 * (`normalize_table_column_names`). Names are unique, as a table's are.
 * Which column keeps the plain name depends on the batch's columns, so a
 * batch without the colliding column names the other one plainly.
 */
export function normalizeColumnNames(names: readonly string[]): string[] {
	const current = [...names];
	const used = new Set<string>();
	for (const name of names) {
		let candidate = normalizeIdentifier(name);
		if (candidate === name) continue;
		while (used.has(candidate) || current.includes(candidate)) candidate = `_${candidate}`;
		current[current.indexOf(name)] = candidate;
		used.add(candidate);
	}
	return current;
}
