/**
 * A slot variant's props held to its schema and the brand pack (API.md
 * §5.53, the internal plan's B3 gate 2): pure, so the deployment runs
 * them on a draft and CI on a pull request alike, and each answers the same.
 *
 * `lintSlotProps({ props, schema, brand, hosts })` walks every string in the
 * props beside the JSON Schema that types it and returns findings, each
 * `{ id, severity, path, detail }`, `path` a JSON Pointer into the props:
 *
 * - `text_length`: a string longer or shorter than its schema's `maxLength`
 *   or `minLength`, counted in code points as JSON Schema counts, fails; a
 *   text with no `maxLength` warns, as nothing then holds its length.
 * - `colour_token`: a colour, in a prop the schema marks as one (`format:
 *   "color"`), named as one (`color`, `background`, `fill`…), or a value
 *   that reads as one (`#ff5e1f`, `oklch(…)`, `bg-[#f00]`, `text-red-500`),
 *   fails unless it names a colour token: its path (`color.brand`, or
 *   `brand` under `color`), an alias (`{color.brand}`), `var(--color-brand)`
 *   or a Tailwind utility (`bg-brand/80`). A literal equal to a token's
 *   value warns, naming the token to use.
 * - `link_allowed`: a link (a prop named `href`, `url`, `link`, `src`, or
 *   one the schema formats as a URI, and any `http(s)://` in text) fails
 *   unless it is relative to the site, or its host is the project's own or
 *   in the pack's `links.allow` (`*.` a domain's subdomains); a scheme
 *   other than `https`, `http`, `mailto` and `tel` fails; `http` warns.
 * - `banned_phrase`: a phrase in the pack's `voice.banned` fails, matched as
 *   whole words, case, accents of quotes and spacing aside.
 * - `claim_phrase`: a claim that needs substantiation warns: ranks (`#1`,
 *   `best`, `leading`), certainty (`guaranteed`, `clinically`, `proven`),
 *   superlatives (`fastest`, `cheapest`, `most trusted`), and prices and
 *   discounts (`$9`, `50% off`, `save 20%`), beside the pack's own phrases,
 *   unless inside a phrase the pack lists as substantiated.
 * - `reading_level`: the props' text over the pack's `max_grade` by
 *   Flesch–Kincaid warns (`readability.ts`, English only, 20 words at least).
 *
 * A lint with nothing to say answers one `pass` at the root, so a list
 * shows what was checked. Strings the schema enumerates are the code's own
 * choices and are not read as copy. Tone is not linted: rules hold what
 * rules can, and a model's judgement of tone is for later, behind a
 * setting (§5.53).
 */

import { type DtcgColour, type FlatToken } from "./dtcg.ts";
import { parseCssColour, sameColour } from "./css.ts";
import { allowedHostOf, type PreparedBrand } from "./format.ts";
import { MIN_WORDS, readability } from "./readability.ts";

export const LINT_IDS = [
	"text_length",
	"colour_token",
	"link_allowed",
	"banned_phrase",
	"claim_phrase",
	"reading_level",
] as const;

export type LintId = (typeof LINT_IDS)[number];

export type Severity = "pass" | "warn" | "fail";

export interface Finding {
	id: LintId;
	severity: Severity;
	/** A JSON Pointer into the props; `""` for the whole. */
	path: string;
	detail: string;
}

export interface LintInput {
	props: unknown;
	/** The slot's JSON Schema; without it, lengths are not checked. */
	schema?: unknown;
	/** The project's pack (`prepareBrand`); without it, colours, phrases and the reading level are not. */
	brand?: PreparedBrand | null;
	/** The project's own hosts, which links may go to beside the pack's. */
	hosts?: readonly string[];
}

/** A claim that needs substantiation, by kind: words matched whole, `pattern`s as written. */
export const DEFAULT_CLAIMS: ReadonlyArray<{
	kind: string;
	phrases?: readonly string[];
	pattern?: RegExp;
}> = [
	{
		kind: "a rank",
		phrases: [
			"#1",
			"no. 1",
			"number one",
			"best",
			"the only",
			"leading",
			"market-leading",
			"industry-leading",
			"world's",
			"top-rated",
			"top rated",
			"award-winning",
			"unbeatable",
			"unmatched",
			"unrivalled",
			"unrivaled",
		],
	},
	{
		kind: "a certainty",
		phrases: [
			"guaranteed",
			"guarantee",
			"100%",
			"risk-free",
			"proven",
			"clinically",
			"scientifically",
			"doctor recommended",
			"certified",
			"approved by",
			"official",
		],
	},
	{
		kind: "a superlative",
		phrases: [
			"fastest",
			"cheapest",
			"easiest",
			"safest",
			"simplest",
			"smartest",
			"biggest",
			"largest",
			"lowest",
			"highest",
			"greatest",
			"strongest",
			"most popular",
			"most trusted",
			"most advanced",
			"most secure",
			"better than",
			"faster than",
			"cheaper than",
		],
	},
	{
		kind: "a price or a discount",
		phrases: ["discount", "on sale", "price match", "lowest price", "half price", "free shipping"],
		pattern:
			/(?:[$€£¥₹]\s?\d[\d,.]*|\b\d[\d,.]*\s?(?:usd|eur|gbp|dollars?|euros?|pounds?)\b|\b\d{1,3}\s?%\s?off\b|\bsave\s+(?:up\s+to\s+)?[$€£]?\d[\d,.]*%?)/giu,
	},
];

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const pointerPart = (name: string) => name.replaceAll("~", "~0").replaceAll("/", "~1");

/** Text as phrases are matched in it: NFKC, lower case, straight quotes, single spaces. */
export function normalise(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[‘’‛′]/gu, "'")
		.replace(/[“”‟″]/gu, '"')
		.replace(/[‐-―−]/gu, "-")
		.replace(/\s+/gu, " ");
}

const WORD = /[\p{L}\p{N}]/u;

/** Each place a phrase stands in text as whole words: [start, end) in the normalised text. */
export function phraseAt(text: string, phrase: string): Array<[number, number]> {
	const needle = normalise(phrase).trim();
	if (needle === "") return [];
	const found: Array<[number, number]> = [];
	let from = 0;
	for (;;) {
		const at = text.indexOf(needle, from);
		if (at === -1) return found;
		const end = at + needle.length;
		const before = text[at - 1];
		const after = text[end];
		const startsWord = WORD.test(needle[0] as string);
		const endsWord = WORD.test(needle.at(-1) as string);
		if (
			(!startsWord || before === undefined || !WORD.test(before)) &&
			(!endsWord || after === undefined || !WORD.test(after))
		) {
			found.push([at, end]);
		}
		from = at + 1;
	}
}

// --- The schema beside the props ---------------------------------------------

type Schema = Record<string, unknown>;

/** A `$ref` within the schema: `#/$defs/x` or `#/definitions/x`. */
function deref(schema: Schema, root: Schema, depth = 0): Schema {
	if (depth > 16 || typeof schema.$ref !== "string") return schema;
	const match = /^#\/(\$defs|definitions)\/(.+)$/u.exec(schema.$ref);
	if (!match) return schema;
	const defs = root[match[1] as string];
	const name = (match[2] as string).replaceAll("~1", "/").replaceAll("~0", "~");
	const next = isObject(defs) ? defs[name] : undefined;
	return isObject(next) ? deref({ ...schema, ...next, $ref: undefined }, root, depth + 1) : schema;
}

const typeMatches = (schema: Schema, value: unknown): boolean => {
	const type = schema.type;
	if (type === undefined) return true;
	const kind = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
	const types = Array.isArray(type) ? type : [type];
	return types.some(
		(t) =>
			t === kind || (t === "integer" && kind === "number") || (t === "number" && kind === "number"),
	);
};

/** The schema a value is held to: `$ref` followed, `allOf` merged, the first `anyOf`/`oneOf` branch its type fits. */
function settle(schema: unknown, root: Schema, value: unknown): Schema | null {
	if (!isObject(schema)) return null;
	let s = deref(schema, root);
	if (Array.isArray(s.allOf)) {
		const merged: Schema = { ...s };
		for (const part of s.allOf) if (isObject(part)) Object.assign(merged, deref(part, root));
		s = merged;
	}
	for (const key of ["anyOf", "oneOf"] as const) {
		const branches = s[key];
		if (!Array.isArray(branches)) continue;
		const fit = branches
			.map((b) => (isObject(b) ? deref(b, root) : null))
			.find((b) => b && typeMatches(b, value));
		if (fit) s = { ...s, ...fit };
	}
	return s;
}

function childSchema(
	parent: Schema | null,
	root: Schema,
	key: string | number,
	value: unknown,
): Schema | null {
	if (!parent) return null;
	if (typeof key === "number") {
		if (Array.isArray(parent.prefixItems) && key < parent.prefixItems.length) {
			return settle(parent.prefixItems[key], root, value);
		}
		if (Array.isArray(parent.items)) return settle(parent.items[key], root, value);
		return settle(parent.items, root, value);
	}
	const properties = parent.properties;
	if (isObject(properties) && Object.hasOwn(properties, key))
		return settle(properties[key], root, value);
	return isObject(parent.additionalProperties)
		? settle(parent.additionalProperties, root, value)
		: null;
}

// --- The props' strings --------------------------------------------------------

interface Leaf {
	path: string;
	/** The prop's own name, or the array's where it is an item. */
	key: string;
	value: string;
	schema: Schema | null;
}

const MAX_LEAVES = 2_000;

function leavesOf(props: unknown, schema: unknown): Leaf[] {
	const root = isObject(schema) ? schema : {};
	const leaves: Leaf[] = [];
	const walk = (value: unknown, s: Schema | null, path: string, key: string, depth: number) => {
		if (depth > 32 || leaves.length >= MAX_LEAVES) return;
		if (typeof value === "string") {
			leaves.push({ path, key, value, schema: s });
		} else if (Array.isArray(value)) {
			for (const [i, item] of value.entries())
				walk(item, childSchema(s, root, i, item), `${path}/${i}`, key, depth + 1);
		} else if (isObject(value)) {
			for (const [name, item] of Object.entries(value)) {
				walk(
					item,
					childSchema(s, root, name, item),
					`${path}/${pointerPart(name)}`,
					name,
					depth + 1,
				);
			}
		}
	};
	walk(props, isObject(schema) ? settle(schema, root, props) : null, "", "", 0);
	return leaves;
}

const COLOUR_KEY =
	/(?:^|[_-]|[a-z])(?:colou?r|background|bg|foreground|fg|fill|stroke|border|accent|tint)$/iu;
const COLOUR_KEY_EXACT =
	/^(?:colou?r|background|bg|foreground|fg|fill|stroke|border|accent|tint)$/iu;
const CLASS_KEY = /(?:^|[_-]|[a-z])class(?:name|es)?$|^class(?:name|es)?$/iu;
const LINK_KEY = /(?:^|[_-]|[a-z])(?:href|url|uri|link|src)$/iu;
const LINK_KEY_EXACT = /^(?:href|url|uri|link|src)$/iu;
const URI_FORMATS = new Set(["uri", "uri-reference", "iri", "iri-reference", "url"]);

const enumerated = (leaf: Leaf) =>
	Array.isArray(leaf.schema?.enum) || leaf.schema?.const !== undefined;
const isColourProp = (leaf: Leaf) =>
	leaf.schema?.format === "color" || COLOUR_KEY_EXACT.test(leaf.key) || COLOUR_KEY.test(leaf.key);
const isLinkProp = (leaf: Leaf) =>
	URI_FORMATS.has(String(leaf.schema?.format)) ||
	LINK_KEY_EXACT.test(leaf.key) ||
	LINK_KEY.test(leaf.key);

// --- Colours -----------------------------------------------------------------------

/** Tailwind's colour utilities, and its default palette's names, which are no brand's unless the pack has them. */
const COLOUR_UTILITY =
	/^(?:[a-z-]+:)*(bg|text|border(?:-[xytrbl])?|fill|stroke|ring|ring-offset|outline|from|via|to|accent|caret|decoration|divide|shadow|placeholder|inset-shadow|drop-shadow)-(\S+?)(?:\/[\w.[\]%]+)?$/u;
const TAILWIND_PALETTE =
	/^(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)|black|white)$/u;

interface ColourIndex {
	/** Every name a colour token goes by: its path, and its path under `color`/`colors` without the group. */
	names: Set<string>;
	tokens: FlatToken[];
}

function colourIndex(tokens: ReadonlyMap<string, FlatToken>): ColourIndex {
	const names = new Set<string>();
	const list: FlatToken[] = [];
	for (const token of tokens.values()) {
		if (token.type !== "color") continue;
		list.push(token);
		names.add(token.path);
		const parts = token.path.split(".").filter((part) => part !== "$root");
		names.add(parts.join("."));
		names.add(parts.join("-"));
		if (parts[0] === "color" || parts[0] === "colors") {
			names.add(parts.slice(1).join("."));
			names.add(parts.slice(1).join("-"));
		}
	}
	names.delete("");
	return { names, tokens: list };
}

type ColourVerdict =
	| { kind: "token"; name: string }
	| { kind: "literal"; colour: DtcgColour; match?: string }
	| { kind: "foreign"; detail: string }
	| { kind: "none" };

function judgeColour(value: string, index: ColourIndex, named: boolean): ColourVerdict {
	const text = value.trim();
	const alias = /^\{([^{}]+)\}$/u.exec(text)?.[1];
	if (alias !== undefined) {
		return index.names.has(alias)
			? { kind: "token", name: alias }
			: { kind: "foreign", detail: `\`{${alias}}\` names no colour token` };
	}
	const variable = /^var\(\s*--([A-Za-z0-9_-]+)\s*(?:,.*)?\)$/su.exec(text)?.[1];
	if (variable !== undefined) {
		const name = variable.replace(/^colou?rs?-/u, "");
		return index.names.has(name) || index.names.has(variable)
			? { kind: "token", name }
			: { kind: "foreign", detail: `\`var(--${variable})\` is no colour token` };
	}
	if (named && index.names.has(text)) return { kind: "token", name: text };
	const literal = parseCssColour(text);
	if (literal) {
		const match = index.tokens.find((token) => sameColour(literal, token.value as DtcgColour));
		return match
			? { kind: "literal", colour: literal, match: match.path }
			: { kind: "literal", colour: literal };
	}
	const utility = COLOUR_UTILITY.exec(text);
	if (utility) {
		const rest = utility[2] as string;
		if (index.names.has(rest)) return { kind: "token", name: rest };
		const arbitrary = /^\[(.+)\]$/u.exec(rest)?.[1];
		if (arbitrary !== undefined) {
			const inner = parseCssColour(arbitrary.replaceAll("_", " "));
			if (inner) {
				const match = index.tokens.find((token) => sameColour(inner, token.value as DtcgColour));
				return match
					? { kind: "literal", colour: inner, match: match.path }
					: { kind: "literal", colour: inner };
			}
			const v = /^(?:color:)?var\(--([A-Za-z0-9_-]+)\)$/u.exec(arbitrary)?.[1];
			if (v !== undefined) return judgeColour(`var(--${v})`, index, true);
			return { kind: "none" };
		}
		if (TAILWIND_PALETTE.test(rest)) {
			return {
				kind: "foreign",
				detail: `\`${text}\` is Tailwind's \`${rest}\`, not one of the brand's colour tokens`,
			};
		}
	}
	return { kind: "none" };
}

// --- Links -------------------------------------------------------------------------

function hostAllowed(host: string, allowed: readonly string[]): boolean {
	const h = host.toLowerCase().replace(/\.$/u, "");
	return allowed.some((entry) =>
		entry.startsWith("*.")
			? h.endsWith(entry.slice(1)) && h.length > entry.length - 1
			: h === entry,
	);
}

function judgeLink(
	link: string,
	allowed: readonly string[],
): { severity: Severity; detail: string } | null {
	// As a browser reads it: tabs and newlines dropped, a backslash a slash, so `/\evil.com` is that host.
	const text = link
		.trim()
		.replace(/[\t\n\r]/gu, "")
		.replaceAll("\\", "/");
	if (text === "") return null;
	if (/^(?:[/?#.]|[^:/?#]+(?:[/?#]|$))/u.test(text) && !text.startsWith("//")) return null;
	let url: URL;
	try {
		url = new URL(text.startsWith("//") ? `https:${text}` : text);
	} catch {
		return { severity: "fail", detail: `\`${text}\` is not a URL` };
	}
	const scheme = url.protocol;
	if (scheme === "tel:") return null;
	if (scheme === "mailto:") {
		const domain = url.pathname.split("@")[1]?.split("?")[0] ?? "";
		return hostAllowed(domain, allowed)
			? null
			: {
					severity: "warn",
					detail: `mail to \`${domain || url.pathname}\`, which is neither the project's host nor in the brand's links.allow`,
				};
	}
	if (scheme !== "https:" && scheme !== "http:") {
		return { severity: "fail", detail: `\`${scheme}\` links are never allowed in a variant` };
	}
	if (allowed.length === 0) {
		return {
			severity: "fail",
			detail: `\`${url.host}\`: no host is allowed, as neither the project's hosts nor the brand's links.allow are known`,
		};
	}
	if (!hostAllowed(url.hostname, allowed)) {
		return {
			severity: "fail",
			detail: `\`${url.hostname}\` is neither the project's host nor in the brand's links.allow`,
		};
	}
	if (scheme === "http:") return { severity: "warn", detail: `\`${text}\` is not https` };
	return null;
}

const URL_IN_TEXT = /\b(?:https?:\/\/|www\.)[^\s<>"'`)\]]+/giu;

// --- The lints ---------------------------------------------------------------------

/** Every lint over a slot's props; see the module's comment. */
export function lintSlotProps(input: LintInput): Finding[] {
	const findings: Finding[] = [];
	const leaves = leavesOf(input.props, input.schema);
	const brand = input.brand ?? null;
	const say = (id: LintId, severity: Severity, path: string, detail: string) =>
		findings.push({ id, severity, path, detail });

	const colours = brand ? colourIndex(brand.tokens) : null;
	const allowed = [
		...(input.hosts ?? []).flatMap((host) => allowedHostOf(host) ?? []),
		...(brand?.hosts ?? []),
	];
	const copy: Leaf[] = [];
	let lengthsChecked = 0;

	for (const leaf of leaves) {
		const fixed = enumerated(leaf);
		const colourProp = isColourProp(leaf);
		// Colours: a class list's each class, else the value whole.
		const parts = CLASS_KEY.test(leaf.key)
			? leaf.value.split(/\s+/u).filter(Boolean)
			: [leaf.value];
		let colourSaid = false;
		for (const part of parts) {
			const verdict = colours ? judgeColour(part, colours, colourProp) : null;
			if (verdict?.kind === "literal") {
				colourSaid = true;
				if (verdict.match) {
					say(
						"colour_token",
						"warn",
						leaf.path,
						`\`${part}\` is the value of \`${verdict.match}\`: name the token, so a change to the brand reaches it`,
					);
				} else {
					say(
						"colour_token",
						"fail",
						leaf.path,
						`\`${part}\` is not one of the brand's ${colours?.tokens.length ?? 0} colour tokens`,
					);
				}
			} else if (verdict?.kind === "foreign") {
				colourSaid = true;
				say("colour_token", "fail", leaf.path, verdict.detail);
			} else if (verdict?.kind === "token") {
				colourSaid = true;
			} else if (!colours && parseCssColour(part)) {
				colourSaid = true;
				say("colour_token", "warn", leaf.path, "a colour, with no brand pack to hold it to");
			}
		}
		if (colourProp && !colourSaid && !fixed) {
			say(
				"colour_token",
				colours ? "fail" : "warn",
				leaf.path,
				colours
					? `\`${leaf.value}\` is not one of the brand's colour tokens`
					: "a colour, with no brand pack to hold it to",
			);
		}
		if (colourProp || CLASS_KEY.test(leaf.key) || (colourSaid && parts.length === 1)) continue;
		// Links.
		if (isLinkProp(leaf)) {
			const verdict = judgeLink(leaf.value, allowed);
			if (verdict) say("link_allowed", verdict.severity, leaf.path, verdict.detail);
			continue;
		}
		if (fixed) continue;
		for (const match of leaf.value.matchAll(URL_IN_TEXT)) {
			const found = match[0].replace(/[.,;:!?]+$/u, "");
			const verdict = judgeLink(found.startsWith("www.") ? `https://${found}` : found, allowed);
			if (verdict) say("link_allowed", verdict.severity, leaf.path, verdict.detail);
		}
		// Lengths.
		const max = leaf.schema?.maxLength;
		const min = leaf.schema?.minLength;
		const length = [...leaf.value].length;
		if (typeof max === "number" || typeof min === "number") lengthsChecked++;
		if (typeof max === "number" && length > max) {
			say("text_length", "fail", leaf.path, `${length} characters, past the slot's ${max}`);
		} else if (typeof min === "number" && length < min) {
			say("text_length", "fail", leaf.path, `${length} characters, under the slot's ${min}`);
		} else if (
			input.schema !== undefined &&
			typeof max !== "number" &&
			/\s/u.test(leaf.value.trim())
		) {
			say(
				"text_length",
				"warn",
				leaf.path,
				`${length} characters, and the slot's schema sets no maxLength to hold it`,
			);
		}
		copy.push(leaf);
	}

	if (input.schema === undefined && copy.length > 0) {
		say("text_length", "warn", "", "no schema: no text's length was checked");
	}

	// Phrases.
	const voice = brand?.pack.voice;
	const substantiated = (voice?.claims?.substantiated ?? []).map((item) => item.phrase);
	for (const leaf of copy) {
		const text = normalise(leaf.value);
		for (const phrase of voice?.banned ?? []) {
			if (phraseAt(text, phrase).length > 0) {
				say("banned_phrase", "fail", leaf.path, `\`${phrase}\` is banned by the brand`);
			}
		}
		const backed = substantiated.flatMap((phrase) => phraseAt(text, phrase));
		const inBacked = ([start, end]: [number, number]) =>
			backed.some(([s, e]) => start >= s && end <= e);
		const claimed = new Set<string>();
		const claim = (kind: string, phrase: string, spans: Array<[number, number]>) => {
			// No match, every match inside a substantiated phrase, or said already: nothing to say.
			if (!spans.some((span) => !inBacked(span)) || claimed.has(phrase)) return;
			claimed.add(phrase);
			say(
				"claim_phrase",
				"warn",
				leaf.path,
				`\`${phrase}\` is ${kind}: it needs substantiation, or the brand's claims.substantiated`,
			);
		};
		const lists = voice?.claims?.defaults === false ? [] : DEFAULT_CLAIMS;
		for (const rule of lists) {
			for (const phrase of rule.phrases ?? []) claim(rule.kind, phrase, phraseAt(text, phrase));
			if (rule.pattern) {
				for (const match of text.matchAll(rule.pattern)) {
					const start = match.index;
					claim(rule.kind, match[0].trim(), [[start, start + match[0].length]]);
				}
			}
		}
		for (const phrase of voice?.claims?.phrases ?? []) {
			claim("a claim the brand lists", phrase, phraseAt(text, phrase));
		}
	}

	// Reading level.
	const target = voice?.reading_level?.max_grade;
	const language = (voice?.language ?? "en").toLowerCase();
	if (target !== undefined && copy.length > 0) {
		if (!language.startsWith("en")) {
			say(
				"reading_level",
				"pass",
				"",
				`not measured: Flesch–Kincaid is English's, and the brand's language is \`${language}\``,
			);
		} else {
			const measured = readability(copy.map((leaf) => leaf.value));
			if (measured.words < MIN_WORDS) {
				say(
					"reading_level",
					"pass",
					"",
					`not judged: ${measured.words} words, under the ${MIN_WORDS} a grade needs`,
				);
			} else {
				const over = measured.grade > target;
				say(
					"reading_level",
					over ? "warn" : "pass",
					"",
					`Flesch–Kincaid grade ${measured.grade} over ${measured.words} words, ${over ? "past" : "within"} the brand's ${target}`,
				);
			}
		}
	}

	// A pass for each lint with nothing to say, so the list shows what was checked.
	const said = new Set(findings.map((finding) => finding.id));
	const passes: Record<LintId, string> = {
		text_length:
			input.schema === undefined
				? "no text"
				: `${lengthsChecked} of ${copy.length} texts held to their schema's lengths`,
		colour_token: colours
			? `every colour is one of ${colours.tokens.length} tokens`
			: "no colour named",
		link_allowed: `every link is relative or to ${allowed.length} allowed hosts`,
		banned_phrase: brand
			? `none of ${voice?.banned?.length ?? 0} banned phrases`
			: "no brand pack: no banned phrases",
		claim_phrase: "no claim that needs substantiation",
		reading_level:
			target === undefined
				? "not judged: the brand sets no reading_level"
				: `within grade ${target}`,
	};
	for (const id of LINT_IDS) {
		if (!said.has(id)) say(id, "pass", "", passes[id]);
	}
	// By lint, then in the props' order.
	return findings.sort((a, b) => LINT_IDS.indexOf(a.id) - LINT_IDS.indexOf(b.id));
}

/** The worst of findings: `fail` over `warn` over `pass`. */
export function worstOf(findings: readonly Finding[]): Severity {
	if (findings.some((finding) => finding.severity === "fail")) return "fail";
	return findings.some((finding) => finding.severity === "warn") ? "warn" : "pass";
}
