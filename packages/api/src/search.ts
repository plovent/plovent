/**
 * PostHog's search of a saved list (`posthog/helpers/trigram_search.py` at
 * `6e7cc9f`): a row matches when the term is in its name or description,
 * any case (`exact`), or when the term is like a stretch of either by
 * PostgreSQL's trigrams (`similar`); only exact rows are kept where there
 * are any; the rest rank by how alike they are. PostgreSQL's `pg_trgm`
 * functions are ported here (`trgm_op.c`: `generate_trgm_only`,
 * `cnt_sml`, `calc_word_similarity`, `iterate_word_similarity`), with its
 * default build: words of letters and digits, lower case, two spaces before
 * and one after each.
 */

import { invalid } from "./errors.ts";

/** The longest term searched: PostHog's `MAX_SEARCH_LENGTH`. */
export const MAX_SEARCH_LENGTH = 200;

/** How alike a name must be: PostHog's `MIN_NAME_TRIGRAM_SIMILARITY`. */
const NAME_THRESHOLD = 0.3;
/** How alike a description must be, freer prose being likelier to look alike. */
const DESCRIPTION_THRESHOLD = 0.4;
/** What a description's likeness weighs against a name's. */
const DESCRIPTION_WEIGHT = 0.5;

const WORD = /[\p{L}\p{N}]+/gu;

/** A text's trigrams in order, repeats kept: `generate_trgm_only`. */
function trigrams(text: string): string[] {
	const out: string[] = [];
	for (const word of text.match(WORD) ?? []) {
		const chars = [" ", " ", ...word.toLowerCase(), " "];
		for (let i = 0; i + 3 <= chars.length; i++) out.push(chars.slice(i, i + 3).join(""));
	}
	return out;
}

/** `CALCSML`, in PostgreSQL's single precision. */
const calcSml = (count: number, len1: number, len2: number) =>
	Math.fround(count / (len1 + len2 - count));

/** `similarity(a, b)`: shared trigrams over all of them, each counted once. */
export function similarity(a: string, b: string): number {
	const one = new Set(trigrams(a));
	const two = new Set(trigrams(b));
	if (one.size === 0 || two.size === 0) return 0;
	let count = 0;
	for (const trigram of one) if (two.has(trigram)) count++;
	return calcSml(count, one.size, two.size);
}

/**
 * `word_similarity(query, text)`: the greatest similarity between the
 * query's trigrams and any unbroken run of the text's.
 */
export function wordSimilarity(query: string, text: string): number {
	const ids = new Map<string, number>();
	const idOf = (trigram: string) => {
		let id = ids.get(trigram);
		if (id === undefined) {
			id = ids.size;
			ids.set(trigram, id);
		}
		return id;
	};
	const found: boolean[] = [];
	for (const trigram of trigrams(query)) found[idOf(trigram)] = true;
	const ulen1 = ids.size;
	const positions = trigrams(text).map(idOf);
	const lastpos = Array.from({ length: ids.size }, () => -1);
	let ulen2 = 0;
	let count = 0;
	let upper = -1;
	let lower = -1;
	let best = 0;
	for (let i = 0; i < positions.length; i++) {
		const index = positions[i] as number;
		if (lower >= 0 || found[index]) {
			if ((lastpos[index] as number) < 0) {
				ulen2++;
				if (found[index]) count++;
			}
			lastpos[index] = i;
		}
		if (!found[index]) continue;
		upper = i;
		if (lower === -1) {
			lower = i;
			ulen2 = 1;
		}
		let current = calcSml(count, ulen1, ulen2);
		// A later start may leave out trigrams the query lacks, and be more alike.
		let tmpCount = count;
		let tmpUlen2 = ulen2;
		const previousLower = lower;
		for (let tmpLower = lower; tmpLower <= upper; tmpLower++) {
			const tried = calcSml(tmpCount, ulen1, tmpUlen2);
			if (tried > current) {
				current = tried;
				ulen2 = tmpUlen2;
				lower = tmpLower;
				count = tmpCount;
			}
			const at = positions[tmpLower] as number;
			if (lastpos[at] === tmpLower) {
				tmpUlen2--;
				if (found[at]) tmpCount--;
			}
		}
		best = Math.max(best, current);
		for (let tmpLower = previousLower; tmpLower < lower; tmpLower++) {
			const at = positions[tmpLower] as number;
			if (lastpos[at] === tmpLower) lastpos[at] = -1;
		}
	}
	return best;
}

/** A term as searched: PostgreSQL refuses NUL, and space around it says nothing. */
export function searchTerm(raw: string | null): string | null {
	if (raw === null) return null;
	if (raw.length > MAX_SEARCH_LENGTH) {
		throw invalid(
			"invalid_value",
			`Search query must be ${MAX_SEARCH_LENGTH} characters or fewer.`,
			"search",
		);
	}
	const term = raw.replaceAll("\u0000", "").trim();
	return term === "" ? null : term;
}

export interface Searched<T> {
	row: T;
	match: "exact" | "similar";
}

/**
 * One field a search scores and matches, PostHog's `TrigramSearchField`:
 * its likeness by word, weighted, over its threshold, and with `full` its
 * likeness whole too. Null where the row has none.
 */
export interface SearchField {
	text: string | null;
	weight?: number;
	threshold?: number;
	full?: boolean;
}

/** A name, PostHog's `NAME_FIELD`: its likeness whole counts too. */
export const nameField = (text: string | null): SearchField => ({ text, full: true });

/** A description, PostHog's `DESCRIPTION_FIELD`: freer prose, so weighed less and held higher. */
export const descriptionField = (text: string | null): SearchField => ({
	text,
	weight: DESCRIPTION_WEIGHT,
	threshold: DESCRIPTION_THRESHOLD,
});

/**
 * The rows a term finds, PostHog's `apply_trigram_search` and
 * `drop_similar_when_exact_exists`: a row is `exact` where the term is in
 * one of its fields, any case, or `alsoExact` says so (a tag's name); else
 * `similar` where a field is like it by trigrams. Only the exact rows where
 * there are any; best first, by each field's likeness weighed, then
 * `tiebreak`.
 */
export function fieldSearch<T>(
	rows: readonly T[],
	term: string,
	fields: (row: T) => { fields: readonly SearchField[]; alsoExact?: boolean },
	tiebreak: (a: T, b: T) => number,
): Searched<T>[] {
	const upperTerm = term.toUpperCase();
	const scored = rows.flatMap((row) => {
		const { fields: searched, alsoExact } = fields(row);
		let exact = alsoExact === true;
		let similar = false;
		let score = 0;
		for (const field of searched) {
			if (field.text === null) continue;
			const word = wordSimilarity(term, field.text);
			if (field.text.toUpperCase().includes(upperTerm)) exact = true;
			if (word > (field.threshold ?? NAME_THRESHOLD)) similar = true;
			score += word * (field.weight ?? 1) + (field.full ? similarity(field.text, term) : 0);
		}
		return exact || similar ? [{ row, exact, score }] : [];
	});
	const anyExact = scored.some((one) => one.exact);
	return scored
		.filter((one) => !anyExact || one.exact)
		.sort((a, b) => b.score - a.score || tiebreak(a.row, b.row))
		.map((one) => ({ row: one.row, match: one.exact ? "exact" : "similar" }));
}

/** Names compared as PostgreSQL's `ORDER BY name` in the C collation: by code point. */
export const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The rows a term finds, best first, each saying how it matched: the exact
 * ones, or where there are none, the similar ones, ranked by the name's
 * likeness and the description's, then by name.
 */
export function trigramSearch<T>(
	rows: readonly T[],
	term: string,
	fields: (row: T) => { name: string; description: string },
): Searched<T>[] {
	return fieldSearch(
		rows,
		term,
		(row) => {
			const { name, description } = fields(row);
			return { fields: [nameField(name), descriptionField(description)] };
		},
		(a, b) => byName(fields(a).name, fields(b).name),
	);
}
