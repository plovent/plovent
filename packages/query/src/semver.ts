/**
 * Versions as PostHog's questions compare them: its `sortableSemver` and the
 * semver operators in `posthog/hogql/property.py` at `6e7cc9f`.
 *
 * A version is three numbers, `X.Y.Z` with no leading zeros, with an
 * optional `v` before them and an optional pre-release or build after, both
 * ignored, and whitespace around. Any other text is no version, and no
 * semver operator matches it: PostHog gates every comparison on the text
 * being one. Versions compare by their numbers, in order.
 *
 * Flags compare versions by PostHog's flags service's rules instead
 * (`@plovent/flags`'s `semver.ts`), which read pre-releases.
 */

/** RE2's `\s`, spelled out: Rust's engine, Basin SQL's, reads `\s` and `\d` as Unicode. */
const SPACE = "[\\t\\n\\f\\r ]";
const NUMBER = "(0|[1-9][0-9]*)";

/** PostHog's `STRICT_SEMVER_REGEX`: a version, its three numbers captured. */
export const SEMVER = `^${SPACE}*v?${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:[-+][^\\t\\n\\f\\r ]*)?${SPACE}*$`;

/**
 * Each number of a version's key, padded to this width with zeros, so that
 * keys sort as their versions do; a longer one is cut, as `lpad` cuts it.
 * ClickHouse reads a number past Int64 as none, so nothing PostHog compares
 * is longer.
 */
export const VERSION_WIDTH = 20;

/** A version's three numbers, as text: null when the text is no version. */
export function versionOf(text: string): [string, string, string] | null {
	const found = new RegExp(SEMVER).exec(text);
	if (!found) return null;
	return [found[1] as string, found[2] as string, found[3] as string];
}

/** A version's key, as SQL builds it from the text (`filters.ts`). */
export function versionKey(numbers: readonly string[]): string {
	return numbers
		.map((n) =>
			n.length >= VERSION_WIDTH ? n.slice(0, VERSION_WIDTH) : n.padStart(VERSION_WIDTH, "0"),
		)
		.join("");
}

export type SemverRange = "semver_tilde" | "semver_caret" | "semver_wildcard";

/**
 * Where a tilde, caret or wildcard range starts and where it stops short,
 * as PostHog's `_tilde_bounds`, `_caret_bounds` and `_wildcard_bounds`
 * work them out; a string thrown where PostHog refuses the value, in its
 * words. Each bound is as PostHog writes it, which need not be a version.
 */
export function rangeOf(operator: SemverRange, value: string): [string, string] {
	const name = { semver_tilde: "Tilde", semver_caret: "Caret", semver_wildcard: "Wildcard" }[
		operator
	];
	const bounds = operator === "semver_wildcard" ? wildcard(value) : parsed(value, operator);
	if (bounds === null) throw `${name} operator requires a valid semver string (e.g., '1.2.3')`;
	return bounds;
}

/** Python's `int()` of a text, as far as a version's number goes: null where it raises. */
function int(text: string): bigint | null {
	const trimmed = text.trim();
	if (!/^[+-]?\d+(?:_\d+)*$/.test(trimmed)) return null;
	return BigInt(trimmed.replaceAll("_", ""));
}

/** PostHog's `parse_semver`, then its tilde's or caret's bounds. */
function parsed(value: string, operator: "semver_tilde" | "semver_caret"): [string, string] | null {
	const base = value.split("-")[0] as string;
	const parts = base.split(".");
	if (!parts[0]) return null;
	const major = parts[0];
	const minor = parts[1] ?? "0";
	const patch = parts[2] ?? "0";
	const [M, m, p] = [int(major), int(minor), int(patch)];
	if (M === null || m === null || p === null) return null;
	if (operator === "semver_tilde") {
		if (parts.length < 2) return [`${major}.0.0`, `${M + 1n}.0.0`];
		return [`${major}.${minor}.${patch}`, `${major}.${m + 1n}.0`];
	}
	const lower = `${major}.${minor}.${patch}`;
	if (M > 0n) return [lower, `${M + 1n}.0.0`];
	if (m > 0n) return [lower, `0.${m + 1n}.0`];
	return [lower, `0.0.${p + 1n}`];
}

/** PostHog's `_wildcard_bounds`: `1.*` is from `1.0.0` up to `2.0.0`. */
function wildcard(value: string): [string, string] | null {
	// Python's `rstrip(".*")`: every `.` and `*` at the end.
	const stripped = value.replace(/[.*]+$/, "");
	if (!stripped) return null;
	const parts = (stripped.split("-")[0] as string).split(".");
	const [major, minor, patch] = parts as [string, string | undefined, string | undefined];
	const M = int(major);
	if (M === null) return null;
	if (parts.length === 1) return [`${major}.0.0`, `${M + 1n}.0.0`];
	const m = int(minor as string);
	if (m === null) return null;
	if (parts.length === 2) return [`${major}.${minor}.0`, `${major}.${m + 1n}.0`];
	const p = int(patch as string);
	if (p === null) return null;
	return [`${major}.${minor}.${patch}.0`, `${major}.${minor}.${p + 1n}.0`];
}
