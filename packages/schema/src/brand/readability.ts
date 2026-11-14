/**
 * How hard copy is to read: the Flesch–Kincaid grade level (Kincaid, Fishburne,
 * Rogers and Chissom, 1975), the US school grade a reader needs, for English:
 *
 *     0.39 × (words ÷ sentences) + 11.8 × (syllables ÷ words) − 15.59
 *
 * Syllables are counted by a rule, not a dictionary: each run of vowels (`y`
 * among them) is one, a final silent `e` is none unless the word ends in a
 * consonant and `le` ("table"), `-es` and `-ed` add none where they are not
 * heard, and every word has at least one. It is within a syllable of a
 * dictionary for most English words, which is all a grade needs.
 *
 * Its limits, said where it is used: the formula and the syllable rule are
 * English's, so other languages are not measured (a Spanish or German
 * sentence reads as harder than it is); it says nothing of tone, jargon or
 * whether the copy is true; and over a short text (a headline and a button)
 * one long word moves it by grades, so under `MIN_WORDS` it is not judged.
 */

/** Below this many words a grade is not judged. */
export const MIN_WORDS = 20;

export interface Readability {
	words: number;
	sentences: number;
	syllables: number;
	/** The Flesch–Kincaid grade, to one decimal. */
	grade: number;
}

/** A word's syllables, by rule. */
export function syllables(word: string): number {
	const w = word.toLowerCase().replace(/[^a-z]/gu, "");
	if (w === "") return 0;
	if (w.length <= 3) return 1;
	// A silent ending: "make", "cakes", "jumped"; never "table", "boxes", "wanted".
	let trimmed = w.replace(/(?:[^laeiouysxzhc]es|[^laeiouytd]ed|[^laeiouy]e)$/u, (end) =>
		end.charAt(0),
	);
	trimmed = trimmed.replace(/^y/u, "");
	const groups = trimmed.match(/[aeiouy]+/gu)?.length ?? 0;
	return Math.max(1, groups);
}

/**
 * The grade of texts, each its own sentence at least: a headline with no
 * full stop is one, as a reader takes it.
 */
export function readability(texts: readonly string[]): Readability {
	let words = 0;
	let sentences = 0;
	let syllableCount = 0;
	for (const text of texts) {
		const parts = text
			.split(/[.!?…]+(?=\s|$)|\n+/u)
			.map((part) => part.trim())
			.filter((part) => /\p{L}/u.test(part));
		for (const part of parts) {
			const found = part.match(/\p{L}[\p{L}\p{N}'’-]*/gu) ?? [];
			if (found.length === 0) continue;
			sentences++;
			words += found.length;
			for (const word of found) syllableCount += syllables(word);
		}
	}
	const grade =
		words === 0 || sentences === 0
			? 0
			: 0.39 * (words / sentences) + 11.8 * (syllableCount / words) - 15.59;
	return { words, sentences, syllables: syllableCount, grade: Math.round(grade * 10) / 10 + 0 };
}
