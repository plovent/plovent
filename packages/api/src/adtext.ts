/**
 * The match report's scoring (API.md §5.66, the internal plan's F5):
 * how far the words an ad group's ads, keywords and searches use are said
 * by the page they land on, in its headline, subhead and call to action. A
 * diagnostic, never a predicted lift: it says which of the ads' words the
 * page says and which it does not, so a variant can be written to say them,
 * and the router's holdout measures whether that helped.
 *
 * Transparent by construction, with no model:
 *
 * - **Words.** Text lower-cased, accents taken off, split on what is not a
 *   letter or digit; one-letter words and a short list of English function
 *   words dropped (`STOPWORDS`).
 * - **Stems.** A light English suffix stripper (`stem`): `-ies` to `-y`,
 *   `-sses` to `-ss`, `-es` after a sibilant, a plural `-s`, then `-ing`,
 *   `-ed` and `-ly` where three letters with a vowel stay (a doubled last
 *   consonant undoubled), then a final `-e`; never below three letters. So
 *   `shoes`, `shoe`; `pricing`, `price`, `prices`; `running`, `run` meet.
 *   Other languages' words meet only as written, less a plural `-s`.
 * - **A term** (a headline, a keyword, a search term) is covered by the
 *   share of its distinct stems the page's copy holds: `matched` all,
 *   `partial` some, `unmatched` none; `phrase` where its stems stand in a
 *   row in one of the page's fields.
 * - **A source's score** is its terms' coverage weighted: a headline or a
 *   keyword one each, a search term by its clicks. **The score** is the
 *   mean of the sources read, out of 10.
 * - **Missing words** are the ads' words the page never says, ranked by the
 *   weight of the terms that use them: what a variant could say.
 *
 * What a page or an ad says is data, never instructions: it is counted and
 * quoted, nothing more.
 */

import { type DefaultTreeAdapterMap, parse } from "parse5";

type Json = Record<string, unknown>;

/** English function words, dropped before matching: they say nothing of intent. */
export const STOPWORDS = new Set(
	(
		"a an and are as at be by for from has have how i in is it its of on or our that the their " +
		"this to was we what when where which who why will with you your yours us me my can do does " +
		"get got than then there these they those up out about into over no not all any more most " +
		"just so if but also via per vs"
	).split(" "),
);

const VOWEL = /[aeiouy]/u;

function undouble(word: string): string {
	const last = word.at(-1);
	return word.length > 3 && last === word.at(-2) && last !== undefined && !"lsz".includes(last)
		? word.slice(0, -1)
		: word;
}

/** A word's stem: the light English stripper above; never below three letters. */
export function stem(word: string): string {
	let w = word;
	if (w.length <= 3 || /^\d+$/u.test(w)) return w;
	if (w.endsWith("ies") && w.length > 4) w = `${w.slice(0, -3)}y`;
	else if (w.endsWith("sses")) w = w.slice(0, -2);
	else if (/(?:s|x|z|ch|sh)es$/u.test(w) && w.length > 4) w = w.slice(0, -2);
	else if (w.endsWith("s") && !/(?:ss|us|is)$/u.test(w)) w = w.slice(0, -1);
	for (const suffix of ["ing", "ed"]) {
		const rest = w.slice(0, -suffix.length);
		if (w.endsWith(suffix) && rest.length >= 3 && VOWEL.test(rest)) {
			w = undouble(rest);
			break;
		}
	}
	if (w.endsWith("ly") && w.length - 2 >= 3) w = w.slice(0, -2);
	if (w.endsWith("e") && w.length - 1 >= 3) w = w.slice(0, -1);
	return w;
}

/** A text's words, in order, as written but lower-cased and without accents: function words dropped. */
export function words(text: string): string[] {
	const plain = text
		.normalize("NFKD")
		.replace(/\p{M}+/gu, "")
		.toLowerCase();
	return (plain.match(/[\p{L}\p{N}]+/gu) ?? []).filter(
		(word) => word.length > 1 && !STOPWORDS.has(word),
	);
}

/** A text's stems, in order. */
export const stems = (text: string): string[] => words(text).map(stem);

/** The page's copy the report scores: what a visitor reads first. */
export interface PageCopy {
	headline: string | null;
	subhead: string | null;
	cta: string | null;
}

export const COPY_FIELDS = ["headline", "subhead", "cta"] as const;
export type CopyField = (typeof COPY_FIELDS)[number];

/** What an ad group's ads say, and what its people searched: a term each. */
export type TermSource = "headline" | "primary_text" | "keyword" | "search_term";

export interface Term {
	text: string;
	source: TermSource;
	/** A headline's or a keyword's 1; a search term's clicks. */
	weight: number;
}

export interface TermMatch {
	text: string;
	source: TermSource;
	weight: number;
	/** The share of its distinct stems the page's copy holds. */
	coverage: number;
	match: "matched" | "partial" | "unmatched";
	/** Its stems in a row in one of the page's fields. */
	phrase: boolean;
	/** Its words the page says, and those it does not, as the term wrote them. */
	said: string[];
	unsaid: string[];
	/** The page's fields that say any of it. */
	fields: CopyField[];
}

export interface SourceScore {
	source: TermSource;
	terms: number;
	/** Weighted coverage, 0 to 1. */
	coverage: number;
	matched: number;
	partial: number;
	unmatched: number;
}

export interface MatchScore {
	/** The mean of the sources' coverage, out of 10, to one place; null with no term. */
	score: number | null;
	sources: SourceScore[];
	/** The ads' words the page never says, by the weight of the terms using them. */
	missing_words: Array<{ word: string; weight: number; terms: number }>;
	terms: TermMatch[];
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/** Whether `needle` stands in a row in `hay`. */
function inARow(hay: readonly string[], needle: readonly string[]): boolean {
	if (needle.length === 0 || needle.length > hay.length) return false;
	outer: for (let i = 0; i + needle.length <= hay.length; i++) {
		for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
		return true;
	}
	return false;
}

/** The terms scored against the page's copy, by the rules above. */
export function scoreMatch(terms: readonly Term[], copy: PageCopy): MatchScore {
	const fields = COPY_FIELDS.map((field) => ({ field, stems: stems(copy[field] ?? "") }));
	const page = new Set(fields.flatMap((one) => one.stems));
	const matches: TermMatch[] = [];
	const missing = new Map<string, { word: string; weight: number; terms: number }>();
	for (const term of terms) {
		const own = words(term.text);
		const distinct = [...new Set(own.map(stem))];
		if (distinct.length === 0) continue;
		const held = distinct.filter((one) => page.has(one));
		const coverage = held.length / distinct.length;
		const said: string[] = [];
		const unsaid: string[] = [];
		const seen = new Set<string>();
		for (const word of own) {
			const s = stem(word);
			if (seen.has(s)) continue;
			seen.add(s);
			if (page.has(s)) said.push(word);
			else {
				unsaid.push(word);
				const one = missing.get(s) ?? { word, weight: 0, terms: 0 };
				one.weight += term.weight;
				one.terms += 1;
				missing.set(s, one);
			}
		}
		const sequence = own.map(stem);
		matches.push({
			text: term.text,
			source: term.source,
			weight: term.weight,
			coverage: round(coverage, 4),
			match: coverage === 1 ? "matched" : coverage > 0 ? "partial" : "unmatched",
			phrase: fields.some((one) => inARow(one.stems, sequence)),
			said,
			unsaid,
			fields: fields
				.filter((one) => distinct.some((s) => one.stems.includes(s)))
				.map((one) => one.field),
		});
	}
	const sources: SourceScore[] = [];
	for (const source of ["headline", "primary_text", "keyword", "search_term"] as const) {
		const own = matches.filter((one) => one.source === source);
		if (own.length === 0) continue;
		const total = own.reduce((sum, one) => sum + one.weight, 0);
		sources.push({
			source,
			terms: own.length,
			coverage:
				total > 0
					? round(own.reduce((sum, one) => sum + one.weight * one.coverage, 0) / total, 4)
					: 0,
			matched: own.filter((one) => one.match === "matched").length,
			partial: own.filter((one) => one.match === "partial").length,
			unmatched: own.filter((one) => one.match === "unmatched").length,
		});
	}
	return {
		score:
			sources.length === 0
				? null
				: round((sources.reduce((sum, one) => sum + one.coverage, 0) / sources.length) * 10, 1),
		sources,
		missing_words: [...missing.values()]
			.map((one) => ({ ...one, weight: round(one.weight, 4) }))
			.sort((a, b) => b.weight - a.weight || b.terms - a.terms || a.word.localeCompare(b.word))
			.slice(0, 15),
		terms: matches,
	};
}

// ---------------------------------------------------------------------------
// The page's copy, from a slot's props or its HTML.

/** The most a field of copy holds: a headline, not a page. */
const FIELD_CHARS = 300;

const clip = (text: string | null | undefined): string | null => {
	const one = (text ?? "").replace(/\s+/gu, " ").trim();
	return one === "" ? null : one.slice(0, FIELD_CHARS);
};

/** Props' names, lower-cased without `_` and `-`, that hold each field: the first found wins. */
const PROP_NAMES: Record<CopyField, readonly string[]> = {
	headline: ["headline", "title", "heading", "h1", "header", "herotitle", "heroheadline"],
	subhead: [
		"subhead",
		"subheadline",
		"subheading",
		"subtitle",
		"tagline",
		"lede",
		"lead",
		"description",
		"body",
		"text",
	],
	cta: [
		"cta",
		"ctalabel",
		"ctatext",
		"button",
		"buttonlabel",
		"buttontext",
		"action",
		"actionlabel",
	],
};

const normal = (name: string) => name.toLowerCase().replace(/[_-]/gu, "");

/** Each string a slot's props hold, by its path, three levels deep at most. */
function strings(props: unknown, path: string[] = [], depth = 0): Array<[string[], string]> {
	if (typeof props === "string") return [[path, props]];
	if (depth >= 3 || typeof props !== "object" || props === null) return [];
	if (Array.isArray(props))
		return props.slice(0, 10).flatMap((one, i) => strings(one, [...path, String(i)], depth + 1));
	return Object.entries(props as Json).flatMap(([key, one]) =>
		strings(one, [...path, key], depth + 1),
	);
}

/**
 * A slot variant's copy, from its props by their names (`PROP_NAMES`): a
 * field named for a CTA whose value is an object reads its `label` or
 * `text`. `unread` names the props' strings no field took.
 */
export function copyOfProps(props: unknown): { copy: PageCopy; unread: string[] } {
	const all = strings(props);
	const copy: PageCopy = { headline: null, subhead: null, cta: null };
	const taken = new Set<string>();
	for (const field of COPY_FIELDS) {
		for (const name of PROP_NAMES[field]) {
			const found = all.find(([path]) => {
				const last = normal(path.at(-1) ?? "");
				const parent = normal(path.at(-2) ?? "");
				return (
					!taken.has(path.join(".")) &&
					(last === name || (parent === name && ["label", "text", "title"].includes(last)))
				);
			});
			if (found) {
				copy[field] = clip(found[1]);
				taken.add(found[0].join("."));
				break;
			}
		}
	}
	return {
		copy,
		unread: all
			.filter(([path]) => !taken.has(path.join(".")))
			.map(([path]) => path.join("."))
			.slice(0, 20),
	};
}

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const SKIPPED = new Set(["script", "style", "noscript", "template", "svg", "head"]);

function textOf(node: Node): string {
	if (node.nodeName === "#text") return (node as DefaultTreeAdapterMap["textNode"]).value;
	if (SKIPPED.has(node.nodeName)) return "";
	const children = (node as { childNodes?: Node[] }).childNodes ?? [];
	return children.map(textOf).join(" ");
}

const attr = (node: Element, name: string) =>
	node.attrs.find((one) => one.name === name)?.value ?? "";

/** Whether an element reads as a call to action: a button, a submit, or a link styled as one. */
function isCta(node: Element): boolean {
	if (node.nodeName === "button") return true;
	if (node.nodeName === "input") return ["submit", "button"].includes(attr(node, "type"));
	if (node.nodeName !== "a") return false;
	return attr(node, "role") === "button" || /\b(?:btn|button|cta)\b/iu.test(attr(node, "class"));
}

/**
 * A page's copy from its HTML, read by parse5 as data, its scripts never
 * run: the first `h1` its headline; the first `h2` or `p` after it its
 * subhead; the first button, submit or link styled as a button after it
 * (else anywhere) its call to action. Its `title` and meta description are
 * said beside, not scored.
 */
export function copyOfHtml(html: string): {
	copy: PageCopy;
	title: string | null;
	description: string | null;
} {
	const document = parse(html);
	let headline: string | null = null;
	let subhead: string | null = null;
	let ctaAfter: string | null = null;
	let ctaAny: string | null = null;
	let title: string | null = null;
	let description: string | null = null;
	const visit = (node: Node) => {
		const name = node.nodeName;
		if (name === "title" && title === null) title = clip(textOf(node));
		if (name === "meta") {
			const element = node as Element;
			if (attr(element, "name").toLowerCase() === "description" && description === null)
				description = clip(attr(element, "content"));
		}
		if (SKIPPED.has(name) && name !== "head") return;
		if ("attrs" in node) {
			const element = node as Element;
			if (name === "h1" && headline === null) {
				headline = clip(textOf(element));
				return;
			}
			if (headline !== null && subhead === null && (name === "h2" || name === "p")) {
				subhead = clip(textOf(element));
				if (subhead !== null) return;
			}
			if (isCta(element)) {
				const label = clip(name === "input" ? attr(element, "value") : textOf(element));
				if (label !== null) {
					ctaAny ??= label;
					if (headline !== null) ctaAfter ??= label;
				}
				return;
			}
		}
		for (const child of (node as { childNodes?: Node[] }).childNodes ?? []) visit(child);
	};
	visit(document as unknown as Node);
	return { copy: { headline, subhead, cta: ctaAfter ?? ctaAny }, title, description };
}
