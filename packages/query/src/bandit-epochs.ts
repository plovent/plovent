/**
 * A bandit's weights versions as its people were split by them (API.md
 * §5.59): each visitor is hashed through the version current when their
 * distinct id was made, which a UUIDv7 says in its first 48 bits, so the
 * evaluator (`@plovent/flags`' `bandit.ts`), the site's Worker and the
 * results all tell the same version of the same id without anything kept
 * on the visitor's side. An id that says no time (a person's own id, a
 * cookieless visitor's daily hash) is the opening version's for the whole
 * run, as is one made before the run's second version.
 *
 * Kept apart from `experiments.ts`, which reads its SQL, so that the
 * evaluator imports it without the queries.
 */

import { type Dialect, literal } from "./dialect.ts";

/** A UUIDv7 as a regular expression, lower case: RE2's syntax, so SQL reads it as JavaScript does. */
export const UUID_V7_PATTERN =
	"^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";

const UUID_V7 = new RegExp(UUID_V7_PATTERN);

/** When an id was made, epoch ms, where it is a UUIDv7 (any case); null for any other id. */
export function madeAtOf(id: string): number | null {
	const lower = id.toLowerCase();
	if (!UUID_V7.test(lower)) return null;
	return Number.parseInt(`${lower.slice(0, 8)}${lower.slice(9, 13)}`, 16);
}

/**
 * The first 13 characters of a UUIDv7 made at `ms`, lower case: what an
 * id made at or after it is not less than, as text, its time being its
 * first 12 hex digits in order.
 */
export function idPrefixOf(ms: number): string {
	const hex = Math.max(0, Math.floor(ms)).toString(16).padStart(12, "0").slice(-12);
	return `${hex.slice(0, 8)}-${hex.slice(8)}`;
}

/**
 * The version an id is split by, as its index in `starts`: the last whose
 * start is not after the id was made. The first's start is null, every id
 * made before the second's and every id that says no time its own.
 */
export function epochIndexOf(madeAt: number | null, starts: readonly (number | null)[]): number {
	if (madeAt === null) return 0;
	for (let i = starts.length - 1; i > 0; i--) {
		const start = starts[i];
		if (start !== null && start !== undefined && madeAt >= start) return i;
	}
	return 0;
}

/**
 * `epochIndexOf` as SQL, of a distinct id `column`: the same index for the
 * same id, its prefix compared as text with each version's start's, as the
 * evaluator compares their times. A constant 0 with one version.
 */
export function epochSql(
	dialect: Dialect,
	column: string,
	starts: readonly (number | null)[],
): string {
	const later = starts
		.map((start, i) => ({ start, i }))
		.filter((one): one is { start: number; i: number } => one.i > 0 && one.start !== null)
		.reverse();
	if (later.length === 0) return "0";
	const prefix = `lower(substr(${column}, 1, 13))`;
	const cases = later
		.map(({ start, i }) => `WHEN ${prefix} >= ${literal(idPrefixOf(start))} THEN ${i}`)
		.join(" ");
	return `CASE WHEN ${dialect.regex(`lower(${column})`, literal(UUID_V7_PATTERN))} THEN CASE ${cases} ELSE 0 END ELSE 0 END`;
}
