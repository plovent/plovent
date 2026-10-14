/**
 * The patterns logs' rules write, run on RE2 (re2js), which matches in time
 * linear in the text, as PostHog's ingest worker runs them on RE2 (its
 * `createTrackedRE2`): an admin's pattern, or a record's body of megabytes,
 * cannot make a match take long. A pattern RE2 cannot compile, lookaround and
 * backreferences among them, matches nothing there; here the API refuses it
 * when the rule is written (`patternProblem`).
 */

import { RE2JS } from "re2js";

/** A compiled pattern: whether it is found anywhere in a text. */
export interface Pattern {
	test(text: string): boolean;
}

/** Flags: none, or PostHog's for a filter's `regex`: case-insensitive, `.` matching newlines. */
export type Flags = "" | "is";

const compiled = new Map<string, Pattern | null>();

/** The pattern compiled with its flags, or null when RE2 cannot compile it. Kept per pattern. */
export function pattern(source: string, flags: Flags = ""): Pattern | null {
	const id = `${flags}/${source}`;
	const kept = compiled.get(id);
	if (kept !== undefined) return kept;
	let found: Pattern | null = null;
	try {
		const regex = RE2JS.compile(source, flags === "is" ? RE2JS.CASE_INSENSITIVE | RE2JS.DOTALL : 0);
		found = { test: (text) => regex.test(text) };
	} catch {
		// Not RE2 syntax, or beyond RE2: lookaround, a backreference, a repeat past 1000.
	}
	if (compiled.size >= 1000) compiled.clear();
	compiled.set(id, found);
	return found;
}

/** Why RE2 cannot compile a pattern, or null when it can. */
export function patternProblem(source: string, flags: Flags = ""): string | null {
	try {
		RE2JS.compile(source, flags === "is" ? RE2JS.CASE_INSENSITIVE | RE2JS.DOTALL : 0);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : "not a pattern RE2 compiles";
	}
}
