/**
 * PII scrubbing at intake, where a project sets `logs_pii_scrub` (API.md
 * §5.23), as PostHog's ingest worker scrubs where a team sets
 * `pii_scrub_logs` (`nodejs/src/logs/log-pii-scrub.ts` at `019dfc5109`, MIT,
 * (c) PostHog Inc.; `LICENSES/posthog`): a record's body and each of its
 * attributes' values, not its resource's, service or severity, with what
 * matches one of seven rules replaced by `{{REDACTED}}` (`Bearer
 * {{REDACTED}}` for a bearer token). Each rule matches the shape of a secret
 * itself, so no JSON is parsed: a secret only a key names stays.
 *
 * PostHog runs the seven as one alternation, the leftmost match first and,
 * at the same place, the earlier rule. RE2 here (re2js) runs that
 * alternation at about 5 MiB/s, having no one literal to look for first;
 * each rule alone has one, and a text without it is passed over at memory
 * speed. So each rule is run alone, and their matches merged the same way:
 * at each point the leftmost of their next matches, the earlier rule where
 * two start together, the next search from its end. The output is the
 * alternation's (`pii.test.ts` holds it to that). Measured in Node 24 on an
 * Apple M-series laptop: 10 MiB without a match in about 75 ms, PostHog's
 * 2 MiB of 8,000 emails in 180 ms, and 10 MiB of 255,750 matches in 1.4 s.
 */

import { RE2JS } from "re2js";

export const PII_REDACTED = "{{REDACTED}}";

export type PiiRuleName =
	| "bearer"
	| "stripe"
	| "github"
	| "slack"
	| "aws_access_key_id"
	| "jwt"
	| "email";

export interface PiiRule {
	name: PiiRuleName;
	pattern: string;
	replacement: string;
}

/**
 * The rules, in PostHog's order, which settles ties: issuer prefixes first,
 * email last, so `Bearer eyJ…` redacts as a bearer token, not a prefix and a
 * JWT.
 */
export const PII_RULES: readonly PiiRule[] = [
	{
		name: "bearer",
		pattern: "(?i:Bearer\\s+[-A-Za-z0-9._~+/]+=*)",
		replacement: `Bearer ${PII_REDACTED}`,
	},
	{ name: "stripe", pattern: "\\bsk_(?:live|test)_[a-zA-Z0-9]{20,}\\b", replacement: PII_REDACTED },
	// ghp_ personal, gho_ oauth, ghu_ user-to-server, ghs_ server, ghr_ refresh: 36 base62
	// characters as GitHub issues them; 20 at least, for a shorter reissue.
	{ name: "github", pattern: "\\bgh[pousr]_[A-Za-z0-9]{20,}\\b", replacement: PII_REDACTED },
	{ name: "slack", pattern: "\\bxox[abeprs]-[A-Za-z0-9-]{10,}\\b", replacement: PII_REDACTED },
	{
		name: "aws_access_key_id",
		pattern: "\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b",
		replacement: PII_REDACTED,
	},
	// `eyJ` is base64url for `{"`: any JWT whose header is a JSON object. Its signature may be empty (`alg: none`).
	{
		name: "jwt",
		pattern: "\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{4,}\\.[A-Za-z0-9_-]*",
		replacement: PII_REDACTED,
	},
	{
		name: "email",
		pattern: "\\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}\\b",
		replacement: PII_REDACTED,
	},
];

const COMPILED = PII_RULES.map((rule) => RE2JS.compile(rule.pattern));

/** A text with each match redacted, and how many were. One count a redaction. */
export function scrubPlainStringWithStats(input: string): {
	output: string;
	piiReplacements: number;
} {
	// Each rule's matcher, where the text holds a match of it at all, and its next match.
	const matchers = COMPILED.map((regex) => (regex.test(input) ? regex.matcher(input) : null));
	const next = COMPILED.map(() => ({ start: -2, end: -2 }));
	let piiReplacements = 0;
	let pieces: string[] | null = null;
	let copiedUpTo = 0;
	let position = 0;
	for (;;) {
		let best = -1;
		for (const [i, matcher] of matchers.entries()) {
			if (matcher === null) continue;
			const found = next[i] as { start: number; end: number };
			// A match the last redaction began before or ran over is searched for again from its end.
			if (found.start < position) {
				if (position <= input.length && matcher.find(position)) {
					found.start = matcher.start();
					found.end = matcher.end();
				} else {
					matchers[i] = null;
					continue;
				}
			}
			if (best === -1 || found.start < (next[best] as { start: number }).start) best = i;
		}
		if (best === -1) break;
		const { start, end } = next[best] as { start: number; end: number };
		if (end === start) {
			// None of the rules matches nothing, but never loop on one that would.
			position = start + 1;
			continue;
		}
		piiReplacements += 1;
		pieces ??= [];
		pieces.push(input.slice(copiedUpTo, start), (PII_RULES[best] as PiiRule).replacement);
		copiedUpTo = end;
		position = end;
	}
	if (pieces === null) return { output: input, piiReplacements };
	pieces.push(input.slice(copiedUpTo));
	return { output: pieces.join(""), piiReplacements };
}

/** A text with each match redacted. */
export function scrubPlainString(input: string): string {
	return scrubPlainStringWithStats(input).output;
}

/** What a scrub reads and writes of a record. */
export interface ScrubbedRecord {
	body: string | null;
	attributes: Record<string, string> | null;
}

/**
 * A record scrubbed in place: its body and each attribute's value. How many
 * redactions, body and attributes together.
 */
export function scrubLogRecord(record: ScrubbedRecord): { piiReplacements: number } {
	let piiReplacements = 0;
	if (record.body !== null && record.body !== undefined) {
		const { output, piiReplacements: n } = scrubPlainStringWithStats(record.body);
		record.body = output;
		piiReplacements += n;
	}
	if (record.attributes !== null && record.attributes !== undefined) {
		for (const key of Object.keys(record.attributes)) {
			const { output, piiReplacements: n } = scrubPlainStringWithStats(
				record.attributes[key] as string,
			);
			record.attributes[key] = output;
			piiReplacements += n;
		}
	}
	return { piiReplacements };
}
