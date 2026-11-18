/**
 * Near-duplicate pages (the internal plan's F1): how much of one
 * page's text another says too, read as the Jaccard similarity of their
 * word shingles, estimated with MinHash and found with locality-sensitive
 * hashing, so a table of a thousand rows is read in a build without a
 * thousand-squared comparisons.
 *
 * Google's spam policies name "scaled content abuse": many pages generated
 * "for the primary purpose of manipulating search rankings and not helping
 * users", among them pages made from a template "without adding value". A
 * page from a table, or a landing page made from another, that says what its
 * siblings say with a name swapped is one. This module measures that, and
 * nothing else: whether a page helps anyone is a person's call, which the
 * measure is put in front of.
 *
 * - **Text.** Lower-cased, accents taken off (NFKD, combining marks
 *   dropped), every run of anything but letters and digits a space; words of
 *   one character dropped.
 * - **Shingles.** Every run of `SHINGLE_WORDS` words (3); a text shorter
 *   than that is one shingle, itself. A word swapped `k` times in `n` changes
 *   about `3k` of each page's shingles: a 300-word page with a name swapped
 *   five times is still 0.9 alike, the template itself.
 * - **MinHash.** `MINHASH_PERMUTATIONS` (128) seeded 32-bit FNV-1a hashes of
 *   each shingle, each permutation's least kept: the share of permutations
 *   two pages agree on estimates their Jaccard similarity, within about
 *   ±0.09 at 95% (1.96 · √(J(1−J)/128) at J = 0.5).
 * - **Banding.** The signature cut into `BANDS` bands (32) of 4 rows; two
 *   pages agreeing on a whole band are candidates, the rest never compared.
 *   A pair at 0.6 is a candidate with probability 1 − (1 − 0.6⁴)³² ≈ 0.99, at
 *   0.42 about half: well below the warning, so none worth telling is lost.
 * - **Thresholds.** `NEAR_DUPLICATE_WARN` (0.6) warns, `NEAR_DUPLICATE_FAIL`
 *   (0.8) fails: at 0.8 a page's own words are under a ninth of what it
 *   says, the rest its siblings'. Both may be set by the caller.
 */

/** Words a shingle holds. */
export const SHINGLE_WORDS = 3;
/** MinHash's permutations: its signature's length. */
export const MINHASH_PERMUTATIONS = 128;
/** The bands the signature is cut into for candidates: 32 of 4. */
export const BANDS = 32;
/** The similarity a warning starts at. */
export const NEAR_DUPLICATE_WARN = 0.6;
/** The similarity a failure starts at. */
export const NEAR_DUPLICATE_FAIL = 0.8;

/** A text's words, as compared: lower-cased, unaccented, of two characters or more. */
export function wordsOf(text: string): string[] {
	return text
		.normalize("NFKD")
		.replace(/\p{M}+/gu, "")
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((word) => word.length > 1);
}

/** A text's shingles: each run of `size` words, or the text itself where it is shorter. */
export function shinglesOf(text: string, size = SHINGLE_WORDS): Set<string> {
	const words = wordsOf(text);
	const shingles = new Set<string>();
	if (words.length === 0) return shingles;
	if (words.length < size) {
		shingles.add(words.join(" "));
		return shingles;
	}
	for (let i = 0; i + size <= words.length; i++) shingles.add(words.slice(i, i + size).join(" "));
	return shingles;
}

/** 32-bit FNV-1a of `text`, from `seed`. */
function fnv1a(text: string, seed: number): number {
	let hash = (0x811c9dc5 ^ seed) >>> 0;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	// A last mix, so seeds a step apart are no near copies of each other.
	hash ^= hash >>> 16;
	hash = Math.imul(hash, 0x85ebca6b) >>> 0;
	hash ^= hash >>> 13;
	return hash >>> 0;
}

/** Each permutation's seed: fixed, so a signature made in one build is read the same in another. */
const SEEDS = Array.from({ length: MINHASH_PERMUTATIONS }, (_, i) =>
	fnv1a(`plovent-minhash-${i}`, 0x9e3779b9),
);

/** A set of shingles' MinHash signature; null for an empty set, which is like nothing. */
export function signatureOf(shingles: ReadonlySet<string>): Uint32Array | null {
	if (shingles.size === 0) return null;
	const least = new Uint32Array(MINHASH_PERMUTATIONS).fill(0xffffffff);
	for (const shingle of shingles) {
		for (let i = 0; i < MINHASH_PERMUTATIONS; i++) {
			const hash = fnv1a(shingle, SEEDS[i] as number);
			if (hash < (least[i] as number)) least[i] = hash;
		}
	}
	return least;
}

/** Two signatures' estimate of their sets' Jaccard similarity: the share of permutations they agree on. */
export function similarityOf(a: Uint32Array, b: Uint32Array): number {
	let same = 0;
	for (let i = 0; i < MINHASH_PERMUTATIONS; i++) if (a[i] === b[i]) same++;
	return same / MINHASH_PERMUTATIONS;
}

/** Two sets' Jaccard similarity, exactly. */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	if (a.size === 0 && b.size === 0) return 0;
	let both = 0;
	for (const one of a) if (b.has(one)) both++;
	return both / (a.size + b.size - both);
}

/** A page compared: its name (a row's key, a slug) and its text. */
export interface ComparedText {
	readonly id: string;
	readonly text: string;
}

/** Two pages found alike: their ids, and how alike, from 0 to 1, rounded to two places. */
export interface NearDuplicate {
	readonly a: string;
	readonly b: string;
	readonly similarity: number;
	readonly level: "warn" | "fail";
}

/** What a near-duplicate check is held to. */
export interface NearDuplicateOptions {
	/** Where a warning starts: `NEAR_DUPLICATE_WARN` unless said. */
	readonly warn?: number | undefined;
	/** Where a failure starts: `NEAR_DUPLICATE_FAIL` unless said. */
	readonly fail?: number | undefined;
}

const round = (value: number) => Math.round(value * 100) / 100;

/**
 * Each pair of `pages` at least `warn` alike, the most alike first: those at
 * `fail` or more `fail`, the rest `warn`. Candidates by banding, each then
 * measured exactly (their shingles' Jaccard), so what is said is no
 * estimate. A page with no words is compared with none.
 */
export function nearDuplicates(
	pages: readonly ComparedText[],
	options: NearDuplicateOptions = {},
): NearDuplicate[] {
	const warn = options.warn ?? NEAR_DUPLICATE_WARN;
	const fail = options.fail ?? NEAR_DUPLICATE_FAIL;
	const shingles = pages.map((page) => shinglesOf(page.text));
	const signatures = shingles.map(signatureOf);
	const rows = MINHASH_PERMUTATIONS / BANDS;
	const candidates = new Set<number>();
	for (let band = 0; band < BANDS; band++) {
		const buckets = new Map<string, number[]>();
		signatures.forEach((signature, index) => {
			if (!signature) return;
			const key = Array.from(signature.subarray(band * rows, (band + 1) * rows)).join(",");
			const bucket = buckets.get(key);
			if (bucket) bucket.push(index);
			else buckets.set(key, [index]);
		});
		for (const bucket of buckets.values()) {
			for (let i = 0; i < bucket.length; i++) {
				for (let j = i + 1; j < bucket.length; j++) {
					candidates.add((bucket[i] as number) * pages.length + (bucket[j] as number));
				}
			}
		}
	}
	const found: NearDuplicate[] = [];
	for (const pair of candidates) {
		const i = Math.floor(pair / pages.length);
		const j = pair % pages.length;
		const similarity = jaccard(shingles[i] as Set<string>, shingles[j] as Set<string>);
		if (similarity < warn) continue;
		found.push({
			a: (pages[i] as ComparedText).id,
			b: (pages[j] as ComparedText).id,
			similarity: round(similarity),
			level: similarity >= fail ? "fail" : "warn",
		});
	}
	return found.sort(
		(x, y) => y.similarity - x.similarity || (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : 1),
	);
}

/**
 * A value's words for comparing: every string in it, depth first, keys in
 * their order, but those that are no prose — a link, an asset id, a colour,
 * a token — joined by spaces.
 */
export function proseOf(value: unknown): string {
	const out: string[] = [];
	const walk = (one: unknown) => {
		if (typeof one === "string") {
			if (
				!/^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|tel:|\/|#|[0-9a-f]{64}\.)/iu.test(one) &&
				/\s|\p{L}{3}/u.test(one)
			) {
				out.push(one);
			}
		} else if (Array.isArray(one)) {
			for (const item of one) walk(item);
		} else if (typeof one === "object" && one !== null) {
			for (const item of Object.values(one)) walk(item);
		}
	};
	walk(value);
	return out.join(" ");
}
