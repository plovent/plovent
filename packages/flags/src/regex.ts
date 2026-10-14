/**
 * The `regex` operators' patterns, run on RE2 (re2js, a JavaScript port of
 * it), which matches in time linear in the text (FLAGS.md §4). A person's
 * property value is the text, so no pattern can hold `/flags`, whatever it
 * nests: `(a|aa)+$` over 100,000 characters takes milliseconds, where V8,
 * which backtracks, took over half a minute on less.
 *
 * RE2's syntax is the one Rust's `regex` crate shares, and PostHog's
 * `fancy-regex` extends: inline flags anywhere (`(?i)`, `(?i:…)`),
 * `(?P<name>…)`, `\A` and `\z` read as PostHog's do. What only `fancy-regex`
 * has, lookaround and backreferences, does not compile here: a flag using it
 * is refused when written, and fails when evaluated, where PostHog runs it
 * under a limit on backtracking.
 */

import { RE2JS } from "re2js";

/** A compiled pattern: whether it is found anywhere in a text. */
export interface Pattern {
	test(text: string): boolean;
}

const compiled = new Map<string, Pattern | null>();

/** The pattern compiled, or null when RE2 cannot compile it. Kept per pattern. */
export function pattern(value: string): Pattern | null {
	const kept = compiled.get(value);
	if (kept !== undefined) return kept;
	let found: Pattern | null = null;
	try {
		const regex = RE2JS.compile(value);
		found = { test: (text) => regex.matcher(text).find() };
	} catch {
		// Not RE2 syntax, or beyond RE2: lookaround, a backreference, a repeat past 1000.
	}
	if (compiled.size >= 1000) compiled.clear();
	compiled.set(value, found);
	return found;
}
