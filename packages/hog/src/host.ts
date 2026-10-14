/**
 * What the VM asks of its host, as PostHog's CDP gives it
 * (`nodejs/src/cdp/utils/hog-exec.ts` at `6e7cc9f`): RE2 for the regex
 * operators, `match` and `extractRegex`, here re2js, the port the flags'
 * patterns already run on; and Node's `crypto` for the hash functions, which
 * a Worker has under `nodejs_compat`.
 */

import crypto from "node:crypto";
import { RE2JS } from "re2js";
import type { ExecOptions } from "./vm/types.ts";

const compiled = new Map<string, RE2JS>();

/** A pattern compiled once; RE2's refusal is the VM's to turn into a data error. */
function compile(regex: string): RE2JS {
	const kept = compiled.get(regex);
	if (kept) return kept;
	const made = RE2JS.compile(regex);
	if (compiled.size >= 1000) compiled.clear();
	compiled.set(regex, made);
	return made;
}

/** The external libraries the VM takes, as PostHog's CDP passes them. */
export const HOG_EXTERNAL: NonNullable<ExecOptions["external"]> = {
	regex: {
		// node-re2's `test`: anywhere in the text.
		match: (regex, value) => compile(regex).matcher(value).find(),
		// The first group, or the whole match without one; empty where none.
		extract: (regex, value) => {
			const matcher = compile(regex).matcher(value);
			if (!matcher.find()) return "";
			return matcher.groupCount() > 0 ? (matcher.group(1) ?? "") : (matcher.group() ?? "");
		},
	},
	crypto,
};
