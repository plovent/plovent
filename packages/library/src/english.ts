/**
 * PostgreSQL's English full-text search, which is how PostHog searches
 * notebooks: Django's `__search` lookup is `to_tsvector(COALESCE(col, ''))
 * @@ plainto_tsquery(value)` in the database's default configuration, and
 * that is `english` (PostHog pins `postgres:15.12-alpine`). Words are
 * lower-cased and stemmed, stop words dropped, and every word left in the
 * query must be in the document: "ponies" finds "a pony", "i ride" needs
 * only "ride", and a query of nothing but stop words finds nothing.
 *
 * Ported from PostgreSQL 15 (REL_15_STABLE at `3693e2b`; PostgreSQL
 * Licence, Portions Copyright (c) 1996-2026, PostgreSQL Global Development
 * Group, Portions Copyright (c) 1994, The Regents of the University of
 * California, its text in LICENSES/postgresql):
 * - the default parser, whole: `wparser_def.c`'s state machine, with its
 *   hyphenated words and their parts, numbers, versions, hosts, URLs,
 *   emails, file paths, XML tags and entities, and `<script>`/`<style>`
 *   bodies skipped;
 * - the `english` configuration (`snowball.sql.in`): words, hyphenated
 *   words and their parts go to `english_stem`; numbers, hosts, URLs,
 *   emails, paths and words with digits go to `simple`, lower-cased and
 *   kept whole; blanks, tags, entities and protocols are dropped;
 * - the two dictionaries (`dict_snowball.c`, `dict_simple.c`): lower-case,
 *   then for `english_stem` drop a stop word (`stopwords/english.stop`) and
 *   stem the rest, leaving a word over 1,000 bytes unstemmed;
 * - and how the lexemes become a `tsvector` or a `tsquery` (`ts_parse.c`,
 *   `to_tsany.c`): a position per token a dictionary took, stop words
 *   included, positions capped at 16,383 and kept to 255 a lexeme; a token
 *   of 2,047 bytes or more ignored, as 15.12 (PostHog's) to 15.19 do (the
 *   branch has since let one of exactly 2,047 in); `plainto_tsquery` ANDing
 *   what is left; and `@@` (`tsvector_op.c`) true when every query lexeme
 *   is present and false for an empty query.
 *
 * Checked against PostgreSQL 15.19 itself: the same tokens, `tsvector`s
 * (positions included) and `tsquery`s for 27,000 generated strings of
 * words, numbers, markup, URLs, paths and punctuation, and for whole
 * Markdown and SGML documents.
 *
 * The stemmer is Snowball's English (Porter2) stemmer as PostgreSQL 15 to 17
 * ship it: Snowball 2.2.0's `algorithms/english.sbl` (BSD-3-Clause,
 * Copyright (c) 2001, Dr Martin Porter, Copyright (c) 2004,2005, Richard
 * Boulton, Copyright (c) 2013, Yoshiki Shibukawa, Copyright (c)
 * 2006,2007,2009,2010,2011,2014-2019, Olly Betts; its text in
 * LICENSES/snowball). The stop words are Snowball's English list, as
 * PostgreSQL ships it.
 *
 * Where this differs from PostgreSQL:
 * - **Character classes.** PostgreSQL asks the C library under the
 *   database's `lc_ctype` (`iswalpha`, `iswdigit`, `iswspace`, `towlower`).
 *   Here they are Unicode's, as glibc builds its UTF-8 classes: a letter is
 *   Alphabetic or a non-ASCII decimal digit, a digit is 0-9, a space is a
 *   Unicode space other than the no-break ones, and lower-casing is
 *   Unicode's simple mapping, a character at a time (so Σ is σ even at a
 *   word's end). ASCII and the common scripts classify the same; a rare
 *   character can differ in a given C library or Unicode version (macOS's
 *   libc, for one, does not count Alphabetic combining marks or other
 *   scripts' digits as letters). A database in the C locale, where every
 *   non-ASCII character is a letter and only ASCII is lower-cased, would
 *   differ more; PostHog's is en_US.UTF-8.
 * - **A word's marks.** `p_isspecial` lets a zero-width character (Unicode
 *   Mn and Me, PostgreSQL 15's table) or one of its listed spacing vowel
 *   signs continue a word. Here Mn and Me come from the JavaScript engine's
 *   Unicode version, not PostgreSQL 15's 14.0.
 * - **Size.** PostgreSQL refuses a `tsvector` over 1 MiB ("string is too
 *   long for tsvector"), failing PostHog's whole search, and its
 *   `plainto_tsquery` runs out of stack on a query of thousands of words.
 *   Here neither has a limit.
 * - **Later PostgreSQL.** 16 and later also let a format character
 *   (Unicode Cf, such as the soft hyphen) continue a word. 18's Snowball
 *   (commit `d19326a`) keeps a double consonant after a leading a, e or o:
 *   "added" stems to "add" there, "ad" here, and 7 of Snowball's 42,603 test
 *   words change. 19's (`2d2e312`) adds more exceptions ("past",
 *   "universe", "-ogist"). Here it is 15's, which PostHog pins.
 *
 * For SQLite's FTS5, `ftsDocument` and `ftsQuery` write the lexemes as
 * tokens that every FTS5 tokenizer keeps whole and none folds together, so
 * an FTS5 match is exactly `@@`.
 */

// ---------------------------------------------------------------------------
// Stop words and the stemmer

/** `english.stop`: the words `english_stem` drops, already lower-case. */
export const STOP_WORDS: ReadonlySet<string> = new Set(
	(
		"i me my myself we our ours ourselves you your yours yourself yourselves he him his " +
		"himself she her hers herself it its itself they them their theirs themselves what " +
		"which who whom this that these those am is are was were be been being have has had " +
		"having do does did doing a an the and but if or because as until while of at by for " +
		"with about against between into through during before after above below to from up " +
		"down in out on off over under again further then once here there when where why how " +
		"all any both each few more most other some such no nor not only own same so than too " +
		"very s t can will just don should now"
	).split(" "),
);

/** `exception1`: whole words with a fixed stem, the invariant ones as themselves. */
const EXCEPTION1: ReadonlyMap<string, string> = new Map([
	["skis", "ski"],
	["skies", "sky"],
	["dying", "die"],
	["lying", "lie"],
	["tying", "tie"],
	["idly", "idl"],
	["gently", "gentl"],
	["ugly", "ugli"],
	["early", "earli"],
	["only", "onli"],
	["singly", "singl"],
	["sky", "sky"],
	["news", "news"],
	["howe", "howe"],
	["atlas", "atlas"],
	["cosmos", "cosmos"],
	["bias", "bias"],
	["andes", "andes"],
]);

/** `exception2`: words left alone once Step 1a has run. */
const EXCEPTION2: ReadonlySet<string> = new Set([
	"inning",
	"outing",
	"canning",
	"herring",
	"earring",
	"proceed",
	"exceed",
	"succeed",
]);

/** Prefixes that are R1 by themselves (`mark_regions`). */
const R1_PREFIXES = ["gener", "commun", "arsen"];

/** Step 1b's suffixes after "-eed" and "-eedly", longest first. */
const STEP1B = ["ingly", "edly", "ing", "ed"];

const STEP2: ReadonlyMap<string, string> = new Map([
	["tional", "tion"],
	["enci", "ence"],
	["anci", "ance"],
	["abli", "able"],
	["entli", "ent"],
	["izer", "ize"],
	["ization", "ize"],
	["ational", "ate"],
	["ation", "ate"],
	["ator", "ate"],
	["alism", "al"],
	["aliti", "al"],
	["alli", "al"],
	["fulness", "ful"],
	["ousli", "ous"],
	["ousness", "ous"],
	["iveness", "ive"],
	["iviti", "ive"],
	["biliti", "ble"],
	["bli", "ble"],
	["ogi", "og"],
	["fulli", "ful"],
	["lessli", "less"],
	["li", ""],
]);

const STEP3: ReadonlyMap<string, string> = new Map([
	["tional", "tion"],
	["ational", "ate"],
	["alize", "al"],
	["icate", "ic"],
	["iciti", "ic"],
	["ical", "ic"],
	["ful", ""],
	["ness", ""],
	["ative", ""],
]);

const STEP4: ReadonlyMap<string, string> = new Map(
	"al ance ence er ic able ible ant ement ment ent ism ate iti ous ive ize ion"
		.split(" ")
		.map((suffix) => [suffix, ""]),
);

/** The letters an "-li" may follow and be dropped (`valid_LI`). */
const VALID_LI = new Set("cdeghkmnrt");
const DOUBLES = new Set(["bb", "dd", "ff", "gg", "mm", "nn", "pp", "rr", "tt"]);

/** `v`. A `Y`, which the prelude makes of a consonant y, is not one. */
function isVowel(c: string | undefined): boolean {
	return c === "a" || c === "e" || c === "i" || c === "o" || c === "u" || c === "y";
}

/** `v_WXY`. */
const isVowelWXY = (c: string | undefined) => isVowel(c) || c === "w" || c === "x" || c === "Y";

function endsWith(w: readonly string[], suffix: string): boolean {
	const start = w.length - suffix.length;
	if (start < 0) return false;
	for (let i = 0; i < suffix.length; i++) if (w[start + i] !== suffix[i]) return false;
	return true;
}

/** Whether any of `w[0..end)` is a vowel: `gopast v`, backwards. */
function vowelBefore(w: readonly string[], end: number): boolean {
	for (let i = 0; i < end; i++) if (isVowel(w[i])) return true;
	return false;
}

/** `gopast v gopast non-v` from `from`: where it ends, or -1. */
function region(w: readonly string[], from: number): number {
	let i = from;
	while (i < w.length && !isVowel(w[i])) i++;
	i++;
	while (i < w.length && isVowel(w[i])) i++;
	return i < w.length ? i + 1 : -1;
}

/** `shortv` with the cursor at `c`: the word up to `c` ends in a short syllable. */
function shortSyllable(w: readonly string[], c: number): boolean {
	if (c >= 3 && !isVowelWXY(w[c - 1]) && isVowel(w[c - 2]) && !isVowel(w[c - 3])) return true;
	return c === 2 && !isVowel(w[1]) && isVowel(w[0]);
}

/** Snowball's `among`: the longest of `suffixes` that `w` ends with. */
function longestSuffix(w: readonly string[], suffixes: ReadonlyMap<string, string>) {
	let best: string | undefined;
	for (const suffix of suffixes.keys()) {
		if ((best === undefined || suffix.length > best.length) && endsWith(w, suffix)) best = suffix;
	}
	return best;
}

function replaceFrom(w: string[], start: number, by: string): void {
	w.length = start;
	w.push(...by);
}

/** Step 1a: possessives and plurals. */
function step1a(w: string[]): void {
	if (endsWith(w, "'s'")) w.length -= 3;
	else if (endsWith(w, "'s")) w.length -= 2;
	else if (endsWith(w, "'")) w.length -= 1;
	if (endsWith(w, "sses")) w.length -= 2;
	else if (endsWith(w, "ied") || endsWith(w, "ies")) {
		const start = w.length - 3;
		replaceFrom(w, start, start >= 2 ? "i" : "ie");
	} else if (endsWith(w, "us") || endsWith(w, "ss")) {
		// kept
	} else if (endsWith(w, "s") && vowelBefore(w, w.length - 2)) {
		// An s goes after a vowel, unless the vowel is just before it ("gas", "gaps").
		w.length -= 1;
	}
}

/** Step 1b: "-eed", "-ed" and "-ing", and the "e" or double letter they leave. */
function step1b(w: string[], p1: number): void {
	if (endsWith(w, "eedly") || endsWith(w, "eed")) {
		const start = w.length - (endsWith(w, "eedly") ? 5 : 3);
		if (start >= p1) replaceFrom(w, start, "ee");
		return;
	}
	const suffix = STEP1B.find((s) => endsWith(w, s));
	if (suffix === undefined) return;
	const start = w.length - suffix.length;
	if (!vowelBefore(w, start)) return;
	w.length = start;
	const end = (w[start - 2] ?? "") + (w[start - 1] ?? "");
	if (end === "at" || end === "bl" || end === "iz") w.push("e");
	else if (DOUBLES.has(end)) w.length -= 1;
	else if (start === p1 && shortSyllable(w, start)) w.push("e");
}

/** Step 1c: a final y after a consonant, not the word's first letter, becomes i. */
function step1c(w: string[]): void {
	const n = w.length;
	if ((w[n - 1] === "y" || w[n - 1] === "Y") && n > 2 && !isVowel(w[n - 2])) w[n - 1] = "i";
}

function step2(w: string[], p1: number): void {
	const suffix = longestSuffix(w, STEP2);
	if (suffix === undefined) return;
	const start = w.length - suffix.length;
	if (start < p1) return;
	if (suffix === "ogi" && w[start - 1] !== "l") return;
	if (suffix === "li" && !VALID_LI.has(w[start - 1] ?? "")) return;
	replaceFrom(w, start, STEP2.get(suffix) ?? "");
}

function step3(w: string[], p1: number, p2: number): void {
	const suffix = longestSuffix(w, STEP3);
	if (suffix === undefined) return;
	const start = w.length - suffix.length;
	if (start < p1 || (suffix === "ative" && start < p2)) return;
	replaceFrom(w, start, STEP3.get(suffix) ?? "");
}

function step4(w: string[], p2: number): void {
	const suffix = longestSuffix(w, STEP4);
	if (suffix === undefined) return;
	const start = w.length - suffix.length;
	if (start < p2) return;
	if (suffix === "ion" && w[start - 1] !== "s" && w[start - 1] !== "t") return;
	w.length = start;
}

function step5(w: string[], p1: number, p2: number): void {
	const start = w.length - 1;
	if (w[start] === "e") {
		if (start >= p2 || (start >= p1 && !shortSyllable(w, start))) w.length = start;
	} else if (w[start] === "l" && start >= p2 && w[start - 1] === "l") w.length = start;
}

/**
 * Snowball's English stemmer: `english_stem` without its stop words and
 * lower-casing, which the dictionary does first.
 */
export function stem(word: string): string {
	const exception = EXCEPTION1.get(word);
	if (exception !== undefined) return exception;
	const w = Array.from(word);
	if (w.length < 3) return word;

	// The prelude: a leading apostrophe goes, and a y that is a consonant
	// (first, or after a vowel) becomes Y.
	if (w[0] === "'") w.shift();
	let yFound = false;
	if (w[0] === "y") {
		w[0] = "Y";
		yFound = true;
	}
	for (let i = 1; i < w.length; i++) {
		if (w[i] === "y" && isVowel(w[i - 1])) {
			w[i] = "Y";
			yFound = true;
		}
	}

	// R1 and R2: after the first non-vowel that follows a vowel, once and twice.
	let p1 = w.length;
	let p2 = w.length;
	const prefix = R1_PREFIXES.find((p) => w.slice(0, p.length).join("") === p);
	const r1 = prefix === undefined ? region(w, 0) : prefix.length;
	if (r1 >= 0) {
		p1 = r1;
		const r2 = region(w, r1);
		if (r2 >= 0) p2 = r2;
	}

	step1a(w);
	if (!EXCEPTION2.has(w.join(""))) {
		step1b(w, p1);
		step1c(w);
		step2(w, p1);
		step3(w, p1, p2);
		step4(w, p2);
		step5(w, p1, p2);
	}
	const out = w.join("");
	return yFound ? out.replaceAll("Y", "y") : out;
}

// ---------------------------------------------------------------------------
// The default parser

/** A token type, by `ts_token_type('default')`'s alias. */
export type TokenType =
	| "asciiword"
	| "word"
	| "numword"
	| "email"
	| "url"
	| "host"
	| "sfloat"
	| "version"
	| "hword_numpart"
	| "hword_part"
	| "hword_asciipart"
	| "blank"
	| "tag"
	| "protocol"
	| "numhword"
	| "asciihword"
	| "hword"
	| "url_path"
	| "file"
	| "float"
	| "int"
	| "uint"
	| "entity";

/** A token of the default parser, as `ts_parse('default', …)` gives it. */
export interface Token {
	type: TokenType;
	text: string;
}

// The token types' numbers, as the parser's.
const ASCIIWORD = 1;
const WORD = 2;
const NUMWORD = 3;
const EMAIL = 4;
const URL = 5;
const HOST = 6;
const SCIENTIFIC = 7;
const VERSIONNUMBER = 8;
const NUMPARTHWORD = 9;
const PARTHWORD = 10;
const ASCIIPARTHWORD = 11;
const SPACE = 12;
const TAG = 13;
const PROTOCOL = 14;
const NUMHWORD = 15;
const ASCIIHWORD = 16;
const HWORD = 17;
const URLPATH = 18;
const FILEPATH = 19;
const DECIMAL = 20;
const SIGNEDINT = 21;
const UNSIGNEDINT = 22;
const XMLENTITY = 23;

const ALIASES: readonly TokenType[] = [
	"blank", // 0 is no token; never read
	"asciiword",
	"word",
	"numword",
	"email",
	"url",
	"host",
	"sfloat",
	"version",
	"hword_numpart",
	"hword_part",
	"hword_asciipart",
	"blank",
	"tag",
	"protocol",
	"numhword",
	"asciihword",
	"hword",
	"url_path",
	"file",
	"float",
	"int",
	"uint",
	"entity",
];

// What a rule does, as `A_*`.
const NEXT = 0;
const BINGO = 1;
const POP = 2;
const PUSH = 4;
const RERUN = 8;
const CLEAR = 16;
const MERGE = 32;
const CLRALL = 64;

/**
 * Where the parser is (`TParserPosition`). `pos` and `len` count UTF-16
 * units, as PostgreSQL's count bytes; `chars` counts characters, as its
 * `lenchartoken` does.
 */
interface Position {
	pos: number;
	charlen: number;
	len: number;
	chars: number;
	state: number;
	prev: Position | undefined;
	/** The rule that pushed the next position, to resume after on a pop. */
	pushedAt: number;
}

type Test = (p: Parser) => boolean;
type Special = (p: Parser) => void;

/**
 * A rule as the table writes it: a test (a character for `p_iseqC`, null
 * for any), what to do, the next state (null to stay), the token type when
 * it ends one, and a special handler.
 */
type Rule = readonly [Test | string | null, number, string | null, number, Special?];

interface Action {
	test: Test | undefined;
	flags: number;
	to: number;
	type: number;
	special: Special | undefined;
}

const codeAt = (p: Parser) => p.text.codePointAt(p.state.pos) ?? -1;

const ALPHA = /^[\p{Alphabetic}\p{Nd}]$/u;
const MARK = /^[\p{Mn}\p{Me}]$/u;
const UNICODE_SPACE = /^[\p{Zs}\p{Zl}\p{Zp}]$/u;

/** `iswalpha`, as glibc classes UTF-8: Alphabetic, and decimal digits other than 0-9. */
function alpha(c: number): boolean {
	if (c < 0x80) return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
	return ALPHA.test(String.fromCodePoint(c));
}

const digit = (c: number) => c >= 0x30 && c <= 0x39;

/** `iswspace`, as glibc's: Unicode's spaces but the no-break ones. */
function space(c: number): boolean {
	if (c < 0x80) return c === 0x20 || (c >= 0x09 && c <= 0x0d);
	if (c === 0xa0 || c === 0x2007 || c === 0x202f) return false;
	return UNICODE_SPACE.test(String.fromCodePoint(c));
}

/**
 * The spacing vowel signs `p_isspecial` lets continue a word although they
 * are not letters (its `strange_letter`).
 */
const STRANGE_LETTERS: ReadonlySet<number> = new Set(
	(
		"0903 093E 093F 0940 0949 094A 094B 094C 0982 0983 09BE 09BF 09C0 09C7 09C8 09CB 09CC " +
		"09D7 0A03 0A3E 0A3F 0A40 0A83 0ABE 0ABF 0AC0 0AC9 0ACB 0ACC 0B02 0B03 0B3E 0B40 0B47 " +
		"0B48 0B4B 0B4C 0B57 0BBE 0BBF 0BC1 0BC2 0BC6 0BC7 0BC8 0BCA 0BCB 0BCC 0BD7 0C01 0C02 " +
		"0C03 0C41 0C42 0C43 0C44 0C82 0C83 0CBE 0CC0 0CC1 0CC2 0CC3 0CC4 0CC7 0CC8 0CCA 0CCB " +
		"0CD5 0CD6 0D02 0D03 0D3E 0D3F 0D40 0D46 0D47 0D48 0D4A 0D4B 0D4C 0D57 0D82 0D83 0DCF " +
		"0DD0 0DD1 0DD8 0DD9 0DDA 0DDB 0DDC 0DDD 0DDE 0DDF 0DF2 0DF3 0F3E 0F3F 0F7F 102B 102C " +
		"1031 1038 103B 103C 1056 1057 1062 1063 1064 1067 1068 1069 106A 106B 106C 106D 1083 " +
		"1084 1087 1088 1089 108A 108B 108C 108F 17B6 17BE 17BF 17C0 17C1 17C2 17C3 17C4 17C5 " +
		"17C7 17C8 1923 1924 1925 1926 1929 192A 192B 1930 1931 1933 1934 1935 1936 1937 1938 " +
		"19B0 19B1 19B2 19B3 19B4 19B5 19B6 19B7 19B8 19B9 19BA 19BB 19BC 19BD 19BE 19BF 19C0 " +
		"19C8 19C9 1A19 1A1A 1A1B 1B04 1B35 1B3B 1B3D 1B3E 1B3F 1B40 1B41 1B43 1B44 1B82 1BA1 " +
		"1BA6 1BA7 1BAA 1C24 1C25 1C26 1C27 1C28 1C29 1C2A 1C2B 1C34 1C35 A823 A824 A827 A880 " +
		"A881 A8B4 A8B5 A8B6 A8B7 A8B8 A8B9 A8BA A8BB A8BC A8BD A8BE A8BF A8C0 A8C1 A8C2 A8C3 " +
		"A952 A953 AA2F AA30 AA33 AA34 AA4D"
	)
		.split(" ")
		.map((hex) => Number.parseInt(hex, 16)),
);

/**
 * `p_isspecial`: no display width (`pg_dsplen` is 0: NUL, or Unicode Mn or
 * Me as PostgreSQL 15 tables them), or a listed vowel sign.
 */
function special(c: number): boolean {
	if (c === 0) return true;
	if (c < 0x300) return false;
	return STRANGE_LETTERS.has(c) || MARK.test(String.fromCodePoint(c));
}

const isEOF: Test = (p) => p.state.pos === p.end || p.state.charlen === 0;
const isAlpha: Test = (p) => alpha(codeAt(p));
const isDigit: Test = (p) => digit(codeAt(p));
const isAlnum: Test = (p) => {
	const c = codeAt(p);
	return alpha(c) || digit(c);
};
const isNotAlnum: Test = (p) => !isAlnum(p);
const isSpace: Test = (p) => space(codeAt(p));
const isXdigit: Test = (p) => {
	const c = codeAt(p) | 0x20;
	return digit(codeAt(p)) || (c >= 0x61 && c <= 0x66);
};
const isSpecial: Test = (p) => special(codeAt(p));
/** `p_isasclet`: an ASCII letter, which is all that ORing in 0x20 maps into a-z. */
const isAsclet: Test = (p) => {
	const c = codeAt(p) | 0x20;
	return c >= 0x61 && c <= 0x7a;
};
/** `p_isurlchar`: printable ASCII less what RFC 3986 disallows. */
const isUrlChar: Test = (p) => {
	const c = codeAt(p);
	return (
		p.state.charlen === 1 &&
		c > 0x20 &&
		c < 0x7f &&
		!'"<>\\^`{|}'.includes(p.text[p.state.pos] ?? "")
	);
};
const isIgnore: Test = (p) => p.ignore;
const isStopHost: Test = (p) => {
	if (!p.wanthost) return false;
	p.wanthost = false;
	return true;
};

/** Advances `p` over what a sub-parser read, when it read a token of `type`. */
function lookahead(p: Parser, sub: Parser, type: number): boolean {
	if (!sub.next() || sub.type !== type) return false;
	p.state.pos += sub.tokenLength;
	p.state.len += sub.tokenLength;
	p.state.chars += sub.tokenChars;
	p.state.charlen = sub.state.charlen;
	return true;
}

/** `p_ishost`: a host starts here. */
const isHost: Test = (p) => {
	const sub = new Parser(p.text, p.state.pos);
	sub.wanthost = true;
	return lookahead(p, sub, HOST);
};

/** `p_isURLPath`: a URL's path starts here. */
const isURLPath: Test = (p) => {
	const sub = new Parser(p.text, p.state.pos);
	sub.state = { ...sub.state, prev: sub.state, state: IN_URL_PATH_FIRST };
	return lookahead(p, sub, URLPATH);
};

/** `SpecialTags`: a `<script>` or `<style>` element's body is skipped as blank. */
const specialTags: Special = (p) => {
	// pg_strncasecmp, which folds ASCII only.
	const head = (n: number) =>
		p.text
			.slice(p.tokenStart, p.tokenStart + n)
			.replaceAll(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) | 0x20));
	switch (p.state.chars) {
		case 8:
			if (head(8) === "</script") p.ignore = false;
			break;
		case 7:
			if (head(7) === "</style") p.ignore = false;
			else if (head(7) === "<script") p.ignore = true;
			break;
		case 6:
			if (head(6) === "<style") p.ignore = true;
			break;
		default:
			break;
	}
};

/** `SpecialFURL`: after a URL, read it again as its host and path. */
const specialFURL: Special = (p) => {
	p.wanthost = true;
	p.state.pos -= p.state.len;
};

/** `SpecialHyphen`: after a hyphenated word, read it again as its parts. */
const specialHyphen: Special = (p) => {
	p.state.pos -= p.state.len;
};

/** `SpecialVerVersion`: a signed decimal with a second point starts over. */
const specialVerVersion: Special = (p) => {
	p.state.pos -= p.state.len;
	p.state.len = 0;
	p.state.chars = 0;
};

/** `wparser_def.c`'s state table, rule for rule. */
const TABLE: Readonly<Record<string, readonly Rule[]>> = {
	Base: [
		[isEOF, NEXT, null, 0],
		["<", PUSH, "InTagFirst", 0],
		[isIgnore, NEXT, "InSpace", 0],
		[isAsclet, NEXT, "InAsciiWord", 0],
		[isAlpha, NEXT, "InWord", 0],
		[isDigit, NEXT, "InUnsignedInt", 0],
		["-", PUSH, "InSignedIntFirst", 0],
		["+", PUSH, "InSignedIntFirst", 0],
		["&", PUSH, "InXMLEntityFirst", 0],
		["~", PUSH, "InFileTwiddle", 0],
		["/", PUSH, "InFileFirst", 0],
		[".", PUSH, "InPathFirstFirst", 0],
		[null, NEXT, "InSpace", 0],
	],
	InNumWord: [
		[isEOF, BINGO, "Base", NUMWORD],
		[isAlnum, NEXT, "InNumWord", 0],
		[isSpecial, NEXT, "InNumWord", 0],
		["@", PUSH, "InEmail", 0],
		["/", PUSH, "InFileFirst", 0],
		[".", PUSH, "InFileNext", 0],
		["-", PUSH, "InHyphenNumWordFirst", 0],
		[null, BINGO, "Base", NUMWORD],
	],
	InAsciiWord: [
		[isEOF, BINGO, "Base", ASCIIWORD],
		[isAsclet, NEXT, null, 0],
		[".", PUSH, "InHostFirstDomain", 0],
		[".", PUSH, "InFileNext", 0],
		["-", PUSH, "InHostFirstAN", 0],
		["-", PUSH, "InHyphenAsciiWordFirst", 0],
		["_", PUSH, "InHostFirstAN", 0],
		["@", PUSH, "InEmail", 0],
		[":", PUSH, "InProtocolFirst", 0],
		["/", PUSH, "InFileFirst", 0],
		[isDigit, PUSH, "InHost", 0],
		[isDigit, NEXT, "InNumWord", 0],
		[isAlpha, NEXT, "InWord", 0],
		[isSpecial, NEXT, "InWord", 0],
		[null, BINGO, "Base", ASCIIWORD],
	],
	InWord: [
		[isEOF, BINGO, "Base", WORD],
		[isAlpha, NEXT, null, 0],
		[isSpecial, NEXT, null, 0],
		[isDigit, NEXT, "InNumWord", 0],
		["-", PUSH, "InHyphenWordFirst", 0],
		[null, BINGO, "Base", WORD],
	],
	InUnsignedInt: [
		[isEOF, BINGO, "Base", UNSIGNEDINT],
		[isDigit, NEXT, null, 0],
		[".", PUSH, "InHostFirstDomain", 0],
		[".", PUSH, "InUDecimalFirst", 0],
		["e", PUSH, "InMantissaFirst", 0],
		["E", PUSH, "InMantissaFirst", 0],
		["-", PUSH, "InHostFirstAN", 0],
		["_", PUSH, "InHostFirstAN", 0],
		["@", PUSH, "InEmail", 0],
		[isAsclet, PUSH, "InHost", 0],
		[isAlpha, NEXT, "InNumWord", 0],
		[isSpecial, NEXT, "InNumWord", 0],
		["/", PUSH, "InFileFirst", 0],
		[null, BINGO, "Base", UNSIGNEDINT],
	],
	InSignedIntFirst: [
		[isEOF, POP, null, 0],
		[isDigit, NEXT | CLEAR, "InSignedInt", 0],
		[null, POP, null, 0],
	],
	InSignedInt: [
		[isEOF, BINGO, "Base", SIGNEDINT],
		[isDigit, NEXT, null, 0],
		[".", PUSH, "InDecimalFirst", 0],
		["e", PUSH, "InMantissaFirst", 0],
		["E", PUSH, "InMantissaFirst", 0],
		[null, BINGO, "Base", SIGNEDINT],
	],
	InSpace: [
		[isEOF, BINGO, "Base", SPACE],
		["<", BINGO, "Base", SPACE],
		[isIgnore, NEXT, null, 0],
		["-", BINGO, "Base", SPACE],
		["+", BINGO, "Base", SPACE],
		["&", BINGO, "Base", SPACE],
		["/", BINGO, "Base", SPACE],
		[isNotAlnum, NEXT, "InSpace", 0],
		[null, BINGO, "Base", SPACE],
	],
	InUDecimalFirst: [
		[isEOF, POP, null, 0],
		[isDigit, CLEAR, "InUDecimal", 0],
		[null, POP, null, 0],
	],
	InUDecimal: [
		[isEOF, BINGO, "Base", DECIMAL],
		[isDigit, NEXT, "InUDecimal", 0],
		[".", PUSH, "InVersionFirst", 0],
		["e", PUSH, "InMantissaFirst", 0],
		["E", PUSH, "InMantissaFirst", 0],
		[null, BINGO, "Base", DECIMAL],
	],
	InDecimalFirst: [
		[isEOF, POP, null, 0],
		[isDigit, CLEAR, "InDecimal", 0],
		[null, POP, null, 0],
	],
	InDecimal: [
		[isEOF, BINGO, "Base", DECIMAL],
		[isDigit, NEXT, "InDecimal", 0],
		[".", PUSH, "InVerVersion", 0],
		["e", PUSH, "InMantissaFirst", 0],
		["E", PUSH, "InMantissaFirst", 0],
		[null, BINGO, "Base", DECIMAL],
	],
	InVerVersion: [
		[isEOF, POP, null, 0],
		[isDigit, RERUN, "InSVerVersion", 0, specialVerVersion],
		[null, POP, null, 0],
	],
	InSVerVersion: [
		[isEOF, POP, null, 0],
		[isDigit, BINGO | CLRALL, "InUnsignedInt", SPACE],
		[null, NEXT, null, 0],
	],
	InVersionFirst: [
		[isEOF, POP, null, 0],
		[isDigit, CLEAR, "InVersion", 0],
		[null, POP, null, 0],
	],
	InVersion: [
		[isEOF, BINGO, "Base", VERSIONNUMBER],
		[isDigit, NEXT, "InVersion", 0],
		[".", PUSH, "InVersionFirst", 0],
		[null, BINGO, "Base", VERSIONNUMBER],
	],
	InMantissaFirst: [
		[isEOF, POP, null, 0],
		[isDigit, CLEAR, "InMantissa", 0],
		["+", NEXT, "InMantissaSign", 0],
		["-", NEXT, "InMantissaSign", 0],
		[null, POP, null, 0],
	],
	InMantissaSign: [
		[isEOF, POP, null, 0],
		[isDigit, CLEAR, "InMantissa", 0],
		[null, POP, null, 0],
	],
	InMantissa: [
		[isEOF, BINGO, "Base", SCIENTIFIC],
		[isDigit, NEXT, "InMantissa", 0],
		[null, BINGO, "Base", SCIENTIFIC],
	],
	InXMLEntityFirst: [
		[isEOF, POP, null, 0],
		["#", NEXT, "InXMLEntityNumFirst", 0],
		[isAsclet, NEXT, "InXMLEntity", 0],
		[":", NEXT, "InXMLEntity", 0],
		["_", NEXT, "InXMLEntity", 0],
		[null, POP, null, 0],
	],
	InXMLEntity: [
		[isEOF, POP, null, 0],
		[isAlnum, NEXT, "InXMLEntity", 0],
		[":", NEXT, "InXMLEntity", 0],
		["_", NEXT, "InXMLEntity", 0],
		[".", NEXT, "InXMLEntity", 0],
		["-", NEXT, "InXMLEntity", 0],
		[";", NEXT, "InXMLEntityEnd", 0],
		[null, POP, null, 0],
	],
	InXMLEntityNumFirst: [
		[isEOF, POP, null, 0],
		["x", NEXT, "InXMLEntityHexNumFirst", 0],
		["X", NEXT, "InXMLEntityHexNumFirst", 0],
		[isDigit, NEXT, "InXMLEntityNum", 0],
		[null, POP, null, 0],
	],
	InXMLEntityNum: [
		[isEOF, POP, null, 0],
		[isDigit, NEXT, "InXMLEntityNum", 0],
		[";", NEXT, "InXMLEntityEnd", 0],
		[null, POP, null, 0],
	],
	InXMLEntityHexNumFirst: [
		[isEOF, POP, null, 0],
		[isXdigit, NEXT, "InXMLEntityHexNum", 0],
		[null, POP, null, 0],
	],
	InXMLEntityHexNum: [
		[isEOF, POP, null, 0],
		[isXdigit, NEXT, "InXMLEntityHexNum", 0],
		[";", NEXT, "InXMLEntityEnd", 0],
		[null, POP, null, 0],
	],
	InXMLEntityEnd: [[null, BINGO | CLEAR, "Base", XMLENTITY]],
	InTagFirst: [
		[isEOF, POP, null, 0],
		["/", PUSH, "InTagCloseFirst", 0],
		["!", PUSH, "InCommentFirst", 0],
		["?", PUSH, "InXMLBegin", 0],
		[isAsclet, PUSH, "InTagName", 0],
		[":", PUSH, "InTagName", 0],
		["_", PUSH, "InTagName", 0],
		[null, POP, null, 0],
	],
	InXMLBegin: [
		[isEOF, POP, null, 0],
		["x", NEXT, "InTag", 0],
		[null, POP, null, 0],
	],
	InTagCloseFirst: [
		[isEOF, POP, null, 0],
		[isAsclet, NEXT, "InTagName", 0],
		[null, POP, null, 0],
	],
	InTagName: [
		[isEOF, POP, null, 0],
		["/", NEXT, "InTagBeginEnd", 0],
		[">", NEXT, "InTagEnd", 0, specialTags],
		[isSpace, NEXT, "InTag", 0, specialTags],
		[isAlnum, NEXT, null, 0],
		[":", NEXT, null, 0],
		["_", NEXT, null, 0],
		[".", NEXT, null, 0],
		["-", NEXT, null, 0],
		[null, POP, null, 0],
	],
	InTagBeginEnd: [
		[isEOF, POP, null, 0],
		[">", NEXT, "InTagEnd", 0],
		[null, POP, null, 0],
	],
	InTag: [
		[isEOF, POP, null, 0],
		[">", NEXT, "InTagEnd", 0, specialTags],
		["'", NEXT, "InTagEscapeK", 0],
		['"', NEXT, "InTagEscapeKK", 0],
		[isAsclet, NEXT, null, 0],
		[isDigit, NEXT, null, 0],
		["=", NEXT, null, 0],
		["-", NEXT, null, 0],
		["_", NEXT, null, 0],
		["#", NEXT, null, 0],
		["/", NEXT, null, 0],
		[":", NEXT, null, 0],
		[".", NEXT, null, 0],
		["&", NEXT, null, 0],
		["?", NEXT, null, 0],
		["%", NEXT, null, 0],
		["~", NEXT, null, 0],
		[isSpace, NEXT, null, 0, specialTags],
		[null, POP, null, 0],
	],
	InTagEscapeK: [
		[isEOF, POP, null, 0],
		["\\", PUSH, "InTagBackSleshed", 0],
		["'", NEXT, "InTag", 0],
		[null, NEXT, "InTagEscapeK", 0],
	],
	InTagEscapeKK: [
		[isEOF, POP, null, 0],
		["\\", PUSH, "InTagBackSleshed", 0],
		['"', NEXT, "InTag", 0],
		[null, NEXT, "InTagEscapeKK", 0],
	],
	InTagBackSleshed: [
		[isEOF, POP, null, 0],
		[null, MERGE, null, 0],
	],
	InTagEnd: [[null, BINGO | CLRALL, "Base", TAG]],
	InCommentFirst: [
		[isEOF, POP, null, 0],
		["-", NEXT, "InCommentLast", 0],
		["D", NEXT, "InTag", 0],
		["d", NEXT, "InTag", 0],
		[null, POP, null, 0],
	],
	InCommentLast: [
		[isEOF, POP, null, 0],
		["-", NEXT, "InComment", 0],
		[null, POP, null, 0],
	],
	InComment: [
		[isEOF, POP, null, 0],
		["-", NEXT, "InCloseCommentFirst", 0],
		[null, NEXT, null, 0],
	],
	InCloseCommentFirst: [
		[isEOF, POP, null, 0],
		["-", NEXT, "InCloseCommentLast", 0],
		[null, NEXT, "InComment", 0],
	],
	InCloseCommentLast: [
		[isEOF, POP, null, 0],
		["-", NEXT, null, 0],
		[">", NEXT, "InCommentEnd", 0],
		[null, NEXT, "InComment", 0],
	],
	InCommentEnd: [[null, BINGO | CLRALL, "Base", TAG]],
	InHostFirstDomain: [
		[isEOF, POP, null, 0],
		[isAsclet, NEXT, "InHostDomainSecond", 0],
		[isDigit, NEXT, "InHost", 0],
		[null, POP, null, 0],
	],
	InHostDomainSecond: [
		[isEOF, POP, null, 0],
		[isAsclet, NEXT, "InHostDomain", 0],
		[isDigit, PUSH, "InHost", 0],
		["-", PUSH, "InHostFirstAN", 0],
		["_", PUSH, "InHostFirstAN", 0],
		[".", PUSH, "InHostFirstDomain", 0],
		["@", PUSH, "InEmail", 0],
		[null, POP, null, 0],
	],
	InHostDomain: [
		[isEOF, BINGO | CLRALL, "Base", HOST],
		[isAsclet, NEXT, "InHostDomain", 0],
		[isDigit, PUSH, "InHost", 0],
		[":", PUSH, "InPortFirst", 0],
		["-", PUSH, "InHostFirstAN", 0],
		["_", PUSH, "InHostFirstAN", 0],
		[".", PUSH, "InHostFirstDomain", 0],
		["@", PUSH, "InEmail", 0],
		[isDigit, POP, null, 0],
		[isStopHost, BINGO | CLRALL, "InURLPathStart", HOST],
		["/", PUSH, "InFURL", 0],
		[null, BINGO | CLRALL, "Base", HOST],
	],
	InPortFirst: [
		[isEOF, POP, null, 0],
		[isDigit, NEXT, "InPort", 0],
		[null, POP, null, 0],
	],
	InPort: [
		[isEOF, BINGO | CLRALL, "Base", HOST],
		[isDigit, NEXT, "InPort", 0],
		[isStopHost, BINGO | CLRALL, "InURLPathStart", HOST],
		["/", PUSH, "InFURL", 0],
		[null, BINGO | CLRALL, "Base", HOST],
	],
	InHostFirstAN: [
		[isEOF, POP, null, 0],
		[isDigit, NEXT, "InHost", 0],
		[isAsclet, NEXT, "InHost", 0],
		[null, POP, null, 0],
	],
	InHost: [
		[isEOF, POP, null, 0],
		[isDigit, NEXT, "InHost", 0],
		[isAsclet, NEXT, "InHost", 0],
		["@", PUSH, "InEmail", 0],
		[".", PUSH, "InHostFirstDomain", 0],
		["-", PUSH, "InHostFirstAN", 0],
		["_", PUSH, "InHostFirstAN", 0],
		[null, POP, null, 0],
	],
	InEmail: [
		[isStopHost, POP, null, 0],
		[isHost, BINGO | CLRALL, "Base", EMAIL],
		[null, POP, null, 0],
	],
	InFileFirst: [
		[isEOF, POP, null, 0],
		[isAsclet, NEXT, "InFile", 0],
		[isDigit, NEXT, "InFile", 0],
		[".", NEXT, "InPathFirst", 0],
		["_", NEXT, "InFile", 0],
		["~", PUSH, "InFileTwiddle", 0],
		[null, POP, null, 0],
	],
	InFileTwiddle: [
		[isEOF, POP, null, 0],
		[isAsclet, NEXT, "InFile", 0],
		[isDigit, NEXT, "InFile", 0],
		["_", NEXT, "InFile", 0],
		["/", NEXT, "InFileFirst", 0],
		[null, POP, null, 0],
	],
	InPathFirst: [
		[isEOF, POP, null, 0],
		[isAsclet, NEXT, "InFile", 0],
		[isDigit, NEXT, "InFile", 0],
		["_", NEXT, "InFile", 0],
		[".", NEXT, "InPathSecond", 0],
		["/", NEXT, "InFileFirst", 0],
		[null, POP, null, 0],
	],
	InPathFirstFirst: [
		[isEOF, POP, null, 0],
		[".", NEXT, "InPathSecond", 0],
		["/", NEXT, "InFileFirst", 0],
		[null, POP, null, 0],
	],
	InPathSecond: [
		[isEOF, BINGO | CLEAR, "Base", FILEPATH],
		["/", NEXT | PUSH, "InFileFirst", 0],
		["/", BINGO | CLEAR, "Base", FILEPATH],
		[isSpace, BINGO | CLEAR, "Base", FILEPATH],
		[null, POP, null, 0],
	],
	InFile: [
		[isEOF, BINGO, "Base", FILEPATH],
		[isAsclet, NEXT, "InFile", 0],
		[isDigit, NEXT, "InFile", 0],
		[".", PUSH, "InFileNext", 0],
		["_", NEXT, "InFile", 0],
		["-", NEXT, "InFile", 0],
		["/", PUSH, "InFileFirst", 0],
		[null, BINGO, "Base", FILEPATH],
	],
	InFileNext: [
		[isEOF, POP, null, 0],
		[isAsclet, CLEAR, "InFile", 0],
		[isDigit, CLEAR, "InFile", 0],
		["_", CLEAR, "InFile", 0],
		[null, POP, null, 0],
	],
	InURLPathFirst: [
		[isEOF, POP, null, 0],
		[isUrlChar, NEXT, "InURLPath", 0],
		[null, POP, null, 0],
	],
	InURLPathStart: [[null, NEXT, "InURLPath", 0]],
	InURLPath: [
		[isEOF, BINGO, "Base", URLPATH],
		[isUrlChar, NEXT, "InURLPath", 0],
		[null, BINGO, "Base", URLPATH],
	],
	InFURL: [
		[isEOF, POP, null, 0],
		[isURLPath, BINGO | CLRALL, "Base", URL, specialFURL],
		[null, POP, null, 0],
	],
	InProtocolFirst: [
		[isEOF, POP, null, 0],
		["/", NEXT, "InProtocolSecond", 0],
		[null, POP, null, 0],
	],
	InProtocolSecond: [
		[isEOF, POP, null, 0],
		["/", NEXT, "InProtocolEnd", 0],
		[null, POP, null, 0],
	],
	InProtocolEnd: [[null, BINGO | CLRALL, "Base", PROTOCOL]],
	InHyphenAsciiWordFirst: [
		[isEOF, POP, null, 0],
		[isAsclet, NEXT, "InHyphenAsciiWord", 0],
		[isAlpha, NEXT, "InHyphenWord", 0],
		[isDigit, NEXT, "InHyphenDigitLookahead", 0],
		[null, POP, null, 0],
	],
	InHyphenAsciiWord: [
		[isEOF, BINGO | CLRALL, "InParseHyphen", ASCIIHWORD, specialHyphen],
		[isAsclet, NEXT, "InHyphenAsciiWord", 0],
		[isAlpha, NEXT, "InHyphenWord", 0],
		[isSpecial, NEXT, "InHyphenWord", 0],
		[isDigit, NEXT, "InHyphenNumWord", 0],
		["-", PUSH, "InHyphenAsciiWordFirst", 0],
		[null, BINGO | CLRALL, "InParseHyphen", ASCIIHWORD, specialHyphen],
	],
	InHyphenWordFirst: [
		[isEOF, POP, null, 0],
		[isAlpha, NEXT, "InHyphenWord", 0],
		[isDigit, NEXT, "InHyphenDigitLookahead", 0],
		[null, POP, null, 0],
	],
	InHyphenWord: [
		[isEOF, BINGO | CLRALL, "InParseHyphen", HWORD, specialHyphen],
		[isAlpha, NEXT, "InHyphenWord", 0],
		[isSpecial, NEXT, "InHyphenWord", 0],
		[isDigit, NEXT, "InHyphenNumWord", 0],
		["-", PUSH, "InHyphenWordFirst", 0],
		[null, BINGO | CLRALL, "InParseHyphen", HWORD, specialHyphen],
	],
	InHyphenNumWordFirst: [
		[isEOF, POP, null, 0],
		[isAlpha, NEXT, "InHyphenNumWord", 0],
		[isDigit, NEXT, "InHyphenDigitLookahead", 0],
		[null, POP, null, 0],
	],
	InHyphenNumWord: [
		[isEOF, BINGO | CLRALL, "InParseHyphen", NUMHWORD, specialHyphen],
		[isAlnum, NEXT, "InHyphenNumWord", 0],
		[isSpecial, NEXT, "InHyphenNumWord", 0],
		["-", PUSH, "InHyphenNumWordFirst", 0],
		[null, BINGO | CLRALL, "InParseHyphen", NUMHWORD, specialHyphen],
	],
	InHyphenDigitLookahead: [
		[isEOF, POP, null, 0],
		[isDigit, NEXT, "InHyphenDigitLookahead", 0],
		[isAlpha, NEXT, "InHyphenNumWord", 0],
		[isSpecial, NEXT, "InHyphenNumWord", 0],
		[null, POP, null, 0],
	],
	InParseHyphen: [
		[isEOF, RERUN, "Base", 0],
		[isAsclet, NEXT, "InHyphenAsciiWordPart", 0],
		[isAlpha, NEXT, "InHyphenWordPart", 0],
		[isDigit, PUSH, "InHyphenUnsignedInt", 0],
		["-", PUSH, "InParseHyphenHyphen", 0],
		[null, RERUN, "Base", 0],
	],
	InParseHyphenHyphen: [
		[isEOF, POP, null, 0],
		[isAlnum, BINGO | CLEAR, "InParseHyphen", SPACE],
		[isSpecial, BINGO | CLEAR, "InParseHyphen", SPACE],
		[null, POP, null, 0],
	],
	InHyphenWordPart: [
		[isEOF, BINGO, "Base", PARTHWORD],
		[isAlpha, NEXT, "InHyphenWordPart", 0],
		[isSpecial, NEXT, "InHyphenWordPart", 0],
		[isDigit, NEXT, "InHyphenNumWordPart", 0],
		[null, BINGO, "InParseHyphen", PARTHWORD],
	],
	InHyphenAsciiWordPart: [
		[isEOF, BINGO, "Base", ASCIIPARTHWORD],
		[isAsclet, NEXT, "InHyphenAsciiWordPart", 0],
		[isAlpha, NEXT, "InHyphenWordPart", 0],
		[isSpecial, NEXT, "InHyphenWordPart", 0],
		[isDigit, NEXT, "InHyphenNumWordPart", 0],
		[null, BINGO, "InParseHyphen", ASCIIPARTHWORD],
	],
	InHyphenNumWordPart: [
		[isEOF, BINGO, "Base", NUMPARTHWORD],
		[isAlnum, NEXT, "InHyphenNumWordPart", 0],
		[isSpecial, NEXT, "InHyphenNumWordPart", 0],
		[null, BINGO, "InParseHyphen", NUMPARTHWORD],
	],
	InHyphenUnsignedInt: [
		[isEOF, POP, null, 0],
		[isDigit, NEXT, null, 0],
		[isAlpha, CLEAR, "InHyphenNumWordPart", 0],
		[isSpecial, CLEAR, "InHyphenNumWordPart", 0],
		[null, POP, null, 0],
	],
};

/** Each state's number, in the table's order. */
const STATE: ReadonlyMap<string, number> = new Map(Object.keys(TABLE).map((name, i) => [name, i]));

function stateNumber(name: string | null): number {
	if (name === null) return -1;
	const n = STATE.get(name);
	if (n === undefined) throw new Error(`no parser state ${name}`);
	return n;
}

const ACTIONS: readonly (readonly Action[])[] = Object.values(TABLE).map((rules) =>
	rules.map(([test, flags, to, type, special]) => {
		let check: Test | undefined;
		if (typeof test === "string") {
			const code = test.charCodeAt(0);
			check = (p) => p.state.charlen === 1 && p.text.charCodeAt(p.state.pos) === code;
		} else check = test ?? undefined;
		return { test: check, flags, to: stateNumber(to), type, special };
	}),
);

const BASE = stateNumber("Base");
const IN_URL_PATH_FIRST = stateNumber("InURLPathFirst");

/** `TParser`: the default parser, from `start` in `text`. */
class Parser {
	readonly text: string;
	readonly end: number;
	state: Position;
	ignore = false;
	wanthost = false;
	tokenStart = 0;
	tokenLength = 0;
	tokenChars = 0;
	type = 0;

	constructor(text: string, start: number) {
		this.text = text;
		this.end = text.length;
		this.state = {
			pos: start,
			charlen: 0,
			len: 0,
			chars: 0,
			state: BASE,
			prev: undefined,
			pushedAt: -1,
		};
	}

	/** The token `next` found. */
	token(): string {
		return this.text.slice(this.tokenStart, this.tokenStart + this.tokenLength);
	}

	/** `TParserGet`: reads the next token, false at the end. */
	next(): boolean {
		if (this.state.pos >= this.end) return false;
		this.tokenStart = this.state.pos;
		this.state.pushedAt = -1;
		let action: Action | undefined;
		while (this.state.pos <= this.end) {
			const at = this.state;
			at.charlen = at.pos === this.end ? 0 : (this.text.codePointAt(at.pos) ?? 0) > 0xffff ? 2 : 1;
			const actions = ACTIONS[at.state] ?? [];
			let i = 0;
			if (at.pushedAt >= 0) {
				// After a pop, carry on from the rule after the one that pushed.
				i = at.pushedAt + 1;
				at.pushedAt = -1;
			}
			action = actions[i];
			while (action?.test !== undefined && !action.test(this)) action = actions[++i];
			if (action === undefined) throw new Error("the parser's state has no rule left");

			action.special?.(this);
			if (action.flags & BINGO) {
				this.tokenLength = this.state.len;
				this.tokenChars = this.state.chars;
				this.state.len = 0;
				this.state.chars = 0;
				this.type = action.type;
			}
			if (action.flags & POP) {
				this.state = this.state.prev ?? this.state;
			} else if (action.flags & PUSH) {
				this.state.pushedAt = i;
				this.state = { ...this.state, prev: this.state, pushedAt: -1 };
			} else if (action.flags & CLEAR) {
				this.state.prev = this.state.prev?.prev;
			} else if (action.flags & CLRALL) {
				this.state.prev = undefined;
			} else if (action.flags & MERGE) {
				const top = this.state;
				this.state = top.prev ?? top;
				this.state.pos = top.pos;
				this.state.charlen = top.charlen;
				this.state.len = top.len;
				this.state.chars = top.chars;
			}
			if (action.to >= 0) this.state.state = action.to;

			if (action.flags & BINGO || (this.state.pos >= this.end && !(action.flags & RERUN))) break;
			if (action.flags & (RERUN | POP)) continue;
			if (this.state.charlen) {
				this.state.pos += this.state.charlen;
				this.state.len += this.state.charlen;
				this.state.chars++;
			}
		}
		return action !== undefined && (action.flags & BINGO) !== 0;
	}
}

/** `ts_parse('default', text)`: every token, blanks included. */
export function parse(text: string): Token[] {
	const parser = new Parser(text, 0);
	const tokens: Token[] = [];
	while (parser.next()) {
		tokens.push({ type: ALIASES[parser.type] ?? "blank", text: parser.token() });
	}
	return tokens;
}

// ---------------------------------------------------------------------------
// The english configuration, tsvector and tsquery

/** `MAXSTRLEN`: a token or lexeme this long in bytes is too long to index. */
const MAX_LEXEME_BYTES = 2047;
/** The longest word `english_stem` stems, in bytes. */
const MAX_STEMMED_BYTES = 1000;
/** `MAXENTRYPOS - 1`: positions past it are kept as it. */
const MAX_POSITION = 16383;
/** `MAXNUMPOS - 1`: the positions kept for one lexeme. */
const MAX_POSITIONS = 255;

const STEMMED = 1;
const SIMPLE = 2;

/** Which dictionary the `english` configuration gives each token type; none drops it. */
const DICTIONARY: Readonly<Record<number, number>> = {
	[ASCIIWORD]: STEMMED,
	[WORD]: STEMMED,
	[ASCIIHWORD]: STEMMED,
	[HWORD]: STEMMED,
	[PARTHWORD]: STEMMED,
	[ASCIIPARTHWORD]: STEMMED,
	[NUMWORD]: SIMPLE,
	[EMAIL]: SIMPLE,
	[URL]: SIMPLE,
	[HOST]: SIMPLE,
	[SCIENTIFIC]: SIMPLE,
	[VERSIONNUMBER]: SIMPLE,
	[NUMPARTHWORD]: SIMPLE,
	[NUMHWORD]: SIMPLE,
	[URLPATH]: SIMPLE,
	[FILEPATH]: SIMPLE,
	[DECIMAL]: SIMPLE,
	[SIGNEDINT]: SIMPLE,
	[UNSIGNEDINT]: SIMPLE,
};

const ASCII = /^\p{ASCII}*$/u;

/** UTF-8 bytes in `s`, counted only when it could pass `limit`. */
function bytesOver(s: string, limit: number): boolean {
	if (s.length * 3 <= limit) return false;
	let bytes = 0;
	for (const ch of s) {
		const c = ch.codePointAt(0) ?? 0;
		bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
	}
	return bytes > limit;
}

/**
 * `towlower`, a character at a time: Unicode's simple lower case. Only
 * İ lower-cases to more than one character in JavaScript (i and a combining
 * dot); `towlower` makes it i.
 */
function lowerCase(s: string): string {
	if (ASCII.test(s)) return s.toLowerCase();
	let out = "";
	for (const ch of s) out += ch === "İ" ? "i" : ch.toLowerCase();
	return out;
}

/** `english_stem`'s lexeme for a token, or null for a stop word. */
function stemmed(token: string): string | null {
	const lower = lowerCase(token);
	if (bytesOver(token, MAX_STEMMED_BYTES)) return lower;
	if (lower === "" || STOP_WORDS.has(lower)) return null;
	return stem(lower) || lower;
}

interface Word {
	lexeme: string;
	position: number;
}

/** `parsetext` with the `english` configuration: the lexemes in order, with positions. */
function words(text: string): Word[] {
	const out: Word[] = [];
	const stems = new Map<string, string | null>();
	const parser = new Parser(text, 0);
	let position = 0;
	while (parser.next()) {
		const dictionary = DICTIONARY[parser.type];
		const token = parser.token();
		// "word is too long to be indexed": skipped, and no position taken.
		if (dictionary === undefined || bytesOver(token, MAX_LEXEME_BYTES - 1)) continue;
		let lexeme: string | null | undefined;
		if (dictionary === SIMPLE) lexeme = lowerCase(token) || null;
		else {
			lexeme = stems.get(token);
			if (lexeme === undefined) {
				lexeme = stemmed(token);
				stems.set(token, lexeme);
			}
		}
		position++;
		if (lexeme === null) continue;
		out.push({ lexeme, position: Math.min(position, MAX_POSITION) });
	}
	return out;
}

/** UTF-8 byte order, as PostgreSQL sorts a `tsvector`'s lexemes: code points, the shorter first. */
function compareLexemes(a: string, b: string): number {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) {
		let x = a.charCodeAt(i);
		let y = b.charCodeAt(i);
		if (x !== y) {
			// UTF-16 puts surrogates (D800-DFFF) before E000-FFFF; code points put them after.
			if (x >= 0xd800 && y >= 0xd800) {
				x += x >= 0xe000 ? -0x800 : 0x2000;
				y += y >= 0xe000 ? -0x800 : 0x2000;
			}
			return x - y;
		}
	}
	return a.length - b.length;
}

/** A `tsvector`: each lexeme with its positions, in PostgreSQL's order. */
export type TsVector = ReadonlyMap<string, readonly number[]>;

/** `to_tsvector('english', text)`. */
export function toTsVector(text: string): TsVector {
	const all = words(text);
	all.sort((a, b) => compareLexemes(a.lexeme, b.lexeme) || a.position - b.position);
	const vector = new Map<string, number[]>();
	for (const { lexeme, position } of all) {
		const positions = vector.get(lexeme);
		if (positions === undefined) vector.set(lexeme, [position]);
		else {
			const last = positions.at(-1);
			if (positions.length < MAX_POSITIONS && last !== MAX_POSITION && last !== position) {
				positions.push(position);
			}
		}
	}
	return vector;
}

/**
 * `plainto_tsquery('english', text)`: the lexemes, every one of which a
 * document must hold, in order and repeats kept. Empty when the text is all
 * stop words and blanks.
 */
export function plainToTsQuery(text: string): string[] {
	return words(text).map((word) => word.lexeme);
}

/** `vector @@ query`: every lexeme present. An empty query matches nothing. */
export function matches(vector: TsVector, query: readonly string[]): boolean {
	return query.length > 0 && query.every((lexeme) => vector.has(lexeme));
}

const quote = (lexeme: string) => `'${lexeme.replaceAll("'", "''").replaceAll("\\", "\\\\")}'`;

/** A `tsvector` as PostgreSQL prints it: `'ate':9 'cat':3 'fat':2,11`. */
export function formatTsVector(vector: TsVector): string {
	return Array.from(
		vector,
		([lexeme, positions]) => `${quote(lexeme)}:${positions.join(",")}`,
	).join(" ");
}

/** A `plainto_tsquery` as PostgreSQL prints it: `'fat' & 'rat'`. */
export function formatTsQuery(query: readonly string[]): string {
	return query.map(quote).join(" & ");
}

// ---------------------------------------------------------------------------
// SQLite FTS5

const PLAIN_TOKEN = /^[a-wyz0-9][a-z0-9]*$/;
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const encoder = new TextEncoder();

/**
 * A lexeme as one FTS5 token of only a-z and 0-9, which every FTS5 tokenizer
 * keeps whole and none case-folds or strips: itself when it is already such
 * a token not starting with x, else x and its UTF-8 in hex. Two lexemes never
 * share a token.
 */
export function ftsToken(lexeme: string): string {
	if (PLAIN_TOKEN.test(lexeme)) return lexeme;
	let hex = "x";
	for (const byte of encoder.encode(lexeme)) hex += byte.toString(16).padStart(2, "0");
	return hex;
}

/** What to store in an FTS5 column for `text`: its lexemes as FTS5 tokens, each once. */
export function ftsDocument(text: string): string {
	return Array.from(toTsVector(text).keys(), ftsToken).join(" ");
}

/**
 * The FTS5 `MATCH` expression for `plainto_tsquery('english', text)`, or
 * undefined when the query has no lexemes: PostgreSQL matches that to
 * nothing, and FTS5 refuses an empty expression. With columns, a row matches
 * when one of them holds every lexeme by itself, as PostHog's
 * `Q(title__search=…) | Q(text_content__search=…)` does, not when the
 * lexemes are spread across them.
 */
export function ftsQuery(text: string, columns: readonly string[] = []): string | undefined {
	const tokens = [...new Set(plainToTsQuery(text).map(ftsToken))];
	if (tokens.length === 0) return undefined;
	const all = tokens.map((token) => `"${token}"`).join(" ");
	if (columns.length === 0) return all;
	for (const column of columns) {
		if (!COLUMN.test(column)) throw new Error(`not an FTS5 column name: ${column}`);
	}
	return columns.map((column) => `${column} : (${all})`).join(" OR ");
}
