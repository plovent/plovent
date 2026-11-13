/**
 * What becomes of an exception whose fingerprint is new once its project has
 * made its hour of new issues (`NEW_ISSUES_PER_HOUR` in lifecycle.ts): it is
 * stored as any other, under its own fingerprint, and linked a step coarser
 * instead of to an issue of its own.
 *
 * - **Its kind's issue**: its type and its message's words, every other
 *   token masked. A site whose messages each carry an id fingerprints anew
 *   on every occurrence, where the id is not one cymbal's `v2` masks (a
 *   number, a hex id, quoted text): `Order ab3xK9 failed` and
 *   `Order zQ81mT failed` are one kind, `Order * failed`, and one issue,
 *   named and counted as any other. A kind's issue is a new issue too, of
 *   the same hour: an eighth of it is kinds', a bucket of their own
 *   (`KIND_ISSUES_SHARE`), so a storm of fingerprints leaves them theirs,
 *   and kinds leave fingerprints' own issues the other seven eighths.
 * - **The rest's issue**, where no issue is made for its kind either: one
 *   a project, never charged, so the number of issues made past the limit
 *   is none. It says what it is; its notices are never charged to a
 *   budget, being how a project hears it passed its limit, and are never
 *   the site's own code to a coding agent, being no one error.
 *
 * The limit is a rate and no more: while new fingerprints keep coming past
 * it, an issue is made of each token as its bucket earns it, the hour's
 * number every hour, and these take the remainder.
 *
 * Neither drops an exception, though suppressed (`neverDropped` in
 * store.ts): one of a kind is no more that issue's than any other of its
 * words. And neither is merged away or split (`MergeResult`): what is
 * linked to it is stored under its own fingerprint, which would not follow.
 *
 * PostHog makes an issue for every fingerprint, however many (cymbal's
 * `issue_resolution.rs` at `de5c050`): it holds issue-created notices to a
 * thousand an hour a team, drops exception events past a team's own rate
 * limits where it set any, and masks more of a message in `v2` so fewer
 * fork. Here the issues themselves are held, and what is past them grouped.
 *
 * A fingerprint here is longer than a client's own may be kept as sent (64
 * bytes) and is no SHA-512, so no exception arrives with one.
 */

import { maskMessage } from "./fingerprint.ts";
import type { LinkItem } from "./process.ts";

const PREFIX = "plovent:exceptions-past-the-hourly-limit-of-new-issues:";

/** The fingerprint of the rest's issue: one a project. */
export const REST_FINGERPRINT = `${PREFIX}all-the-rest`;

const KIND_PREFIX = `${PREFIX}kind:`;

/**
 * What a shard remembers of an event it answered as past the limit, in place
 * of an issue's id, so that a retry of the event is answered the same: its
 * own fingerprint refused here, or its kind's too.
 */
export const OVER_SEEN = "over";
export const OVER_KIND_SEEN = "over:kind";

/** Whether what a shard remembers of an event says this fingerprint of it was refused here. */
export function wasOver(seen: string | null, fingerprint: string): boolean {
	if (seen === null || isRest(fingerprint)) return false;
	return seen === OVER_KIND_SEEN || (seen === OVER_SEEN && !isKind(fingerprint));
}

export const REST_NAME = "Exceptions past the hourly limit of new issues";
export const REST_DESCRIPTION =
	"More new kinds of exception arrived in an hour than a project makes issues for. Those past the limit are kept here, each stored under its own fingerprint. Where every message carries an id, a grouping rule or the SDK's fingerprint keeps them one issue.";

/** Whether a fingerprint is the rest's. */
export const isRest = (fingerprint: string): boolean => fingerprint === REST_FINGERPRINT;

/** Whether a fingerprint is a kind's. */
export const isKind = (fingerprint: string): boolean => fingerprint.startsWith(KIND_PREFIX);

/** Whether a fingerprint is one an exception past the limit is linked under: a kind's, or the rest's. */
export const isPastLimit = (fingerprint: string): boolean =>
	isRest(fingerprint) || isKind(fingerprint);

/**
 * A word: letters and the marks that combine with them (a Thai or Hindi
 * word's vowels, an accent written apart), joined by an apostrophe or a
 * hyphen, and what punctuation ends it.
 */
const WORD = /^[\p{L}\p{M}]+(?:['’-][\p{L}\p{M}]+)*[.,:;!?]?$/u;
/** A capital after the first letter, in a token that is not all capitals: an id's, more often than a word's. */
const MIXED = /^.+\p{Lu}/u;
const CAPITALS = /^[\p{Lu}'’.,:;!?-]+$/u;

/** The longest a kind's words are kept. */
const WORDS_KEPT = 120;

/**
 * A message's words, as a kind is told by them: what `v2` masks masked, then
 * every token that is not a word, and runs of masked tokens made one. Cut
 * once masked, not before: a token of any length is one mask, so where the
 * cut falls does not depend on it.
 */
export function wordsOf(message: string): string {
	const out: string[] = [];
	for (const token of maskMessage(message).split(/\s+/u)) {
		if (token === "") continue;
		const word = WORD.test(token) && (!MIXED.test(token) || CAPITALS.test(token));
		if (word) out.push(token);
		else if (out[out.length - 1] !== "*") out.push("*");
	}
	return Array.from(out.join(" ")).slice(0, WORDS_KEPT).join("").trimEnd();
}

/** Sixteen hex digits of a text: two FNV-1a passes, enough to tell a project's kinds apart. */
function digest(text: string): string {
	let low = 0x811c9dc5;
	let high = 0xcbf29ce4;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		low = Math.imul(low ^ code, 0x01000193);
		high = Math.imul(high ^ (code + i), 0x85ebca6b);
		high ^= high >>> 13;
	}
	const hex = (value: number) => (value >>> 0).toString(16).padStart(8, "0");
	return `${hex(low)}${hex(high)}`;
}

/**
 * An item as its kind's issue takes it: the type it names, and its message's
 * words, those of the whole message where the item carries them (`words`),
 * its description being the message's first 255 characters. The name masked
 * as `v2` masks a message, no further: a type is one word with capitals in
 * it, and a name that is a message (`$issue_name`, a thrown string) carries
 * its ids as numbers more often than not.
 */
export function kindItem(item: LinkItem): LinkItem {
	const { severity: _severity, words: said, ...rest } = item;
	const name = maskMessage(item.name);
	const words = said ?? wordsOf(item.description);
	return {
		...rest,
		fingerprint: `${KIND_PREFIX}${digest(`${name}\n${words}`)}`,
		name,
		description: words,
	};
}

/** An item as the rest's issue takes it. */
export function restItem(item: LinkItem): LinkItem {
	const { severity: _severity, words: _words, ...rest } = item;
	return {
		...rest,
		fingerprint: REST_FINGERPRINT,
		name: REST_NAME,
		description: REST_DESCRIPTION,
	};
}

/** An item a step coarser: its kind's, or past that the rest's. */
export const pastLimit = (item: LinkItem): LinkItem =>
	isKind(item.fingerprint) ? restItem(item) : kindItem(item);
