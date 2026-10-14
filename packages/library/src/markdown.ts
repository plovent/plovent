/**
 * A notebook's markdown, as PostHog's server reads it: the component tags
 * in it (`<Recording id="…" />`, `<Query query={…} />`) and what they refer
 * to, and the diff a save is published as. A notebook is one markdown
 * string; everything it embeds is a tag in that string, not a row.
 *
 * Ported from PostHog at `6e7cc9f` (MIT, Copyright (c) 2020-2026 PostHog
 * Inc., its text in LICENSES/posthog):
 * - the tag scanner, `products/notebooks/backend/util.py` lines 71-79 and
 *   605-1005: a line opens a tag when it starts `<Name` and a space, `>` or
 *   `/`, outside fenced code; the tag ends at `/>` or `</Name>` ending a
 *   line; a quoted or `{…}` value may cross lines, blank ones included; a
 *   blank line outside them ends a malformed tag, which then counts only if
 *   its first line is a whole tag; a scan stops after 1,000 lines or 256 KiB;
 *   a tag the editor escaped (`\<Name`) over several lines is read back; and
 *   a prop is a JSON string (HTML-unescaped), a `{…}` JSON value or literal,
 *   or a bare name, `true`;
 * - a `<Query>` without a `nodeId` given PostHog's stable id
 *   (`mdn-<hash>-<n>`, the same hash its front end makes), and the queries
 *   and saved insights its sharing reads (`iter_markdown_query_nodes`, and
 *   the markdown halves of `extract_referenced_insight_short_ids` and
 *   `extract_inline_query_nodes`, lines 259-356);
 * - the diff, `products/notebooks/backend/markdown_collab.py` lines 30-199:
 *   one replaced span with offsets in UTF-16 code units, never splitting a
 *   surrogate pair, applied as PostHog's front end applies it, and the base
 *   text's CRC-32 over its UTF-16-LE bytes, which a client checks first;
 *   no diff over 64 KiB.
 *
 * What PostHog's server reads in Python is read here as Python reads it:
 * whitespace is `str.isspace`'s (the ASCII separators U+001C-U+001F and
 * U+0085 included, U+FEFF not), `\d` is any Unicode decimal digit, the 256
 * KiB bound counts code points, and quoted props are unescaped as
 * `html.unescape` does (CPython 3.14's `Lib/html/__init__.py`: numeric
 * references by the HTML standard's rules, and named ones longest first).
 *
 * Where this differs from PostHog:
 * - **Named references.** HTML 4.01's 252 names, `&apos;` and the six
 *   upper-case legacy ones are known; the 1,866 that HTML5 added are not,
 *   so one is left as written, or read by a legacy prefix ("&notinva;" as
 *   "¬inva;"). A decimal reference of over 4,300 digits, which Python
 *   refuses to convert, failing whatever in PostHog reads the tag, is out of
 *   range here.
 * - **Numbers are JavaScript's.** Python reads `1.0` and `1e2` in JSON as
 *   floats and keeps them so, which a derived `nodeId`'s hash then sees as
 *   `1.0` and `100.0` where this sees `1` and `100`; and its integers have
 *   no limit, where these lose precision past 2^53. `NaN` and `Infinity`
 *   are read where a whole value is one, as Python's JSON reads them, but
 *   not inside an array or object, which JSON here refuses.
 * - **Unicode.** Decimal digits are the JavaScript engine's Unicode
 *   version's, not Python 3.14's (16.0): a script's digits added since are
 *   a number here and text there.
 * - **Bounded time.** PostHog's whole-tag regex backtracks quadratically on
 *   a tag of many `>`, as Python's `re` does; here it is matched in one
 *   pass, with the same result.
 */

// ---------------------------------------------------------------------------
// Python's characters

/** `str.isspace`: Unicode's Zs, and bidirectional classes WS, B and S. */
function isSpace(code: number): boolean {
	return (
		(code >= 0x09 && code <= 0x0d) ||
		(code >= 0x1c && code <= 0x20) ||
		code === 0x85 ||
		code === 0xa0 ||
		code === 0x1680 ||
		(code >= 0x2000 && code <= 0x200a) ||
		code === 0x2028 ||
		code === 0x2029 ||
		code === 0x202f ||
		code === 0x205f ||
		code === 0x3000
	);
}

/** The same characters, for a regular expression's class. */
const SPACE_CLASS =
	"\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

/** `str.strip()`. */
function strip(text: string): string {
	let start = 0;
	let end = text.length;
	while (start < end && isSpace(text.charCodeAt(start))) start++;
	while (end > start && isSpace(text.charCodeAt(end - 1))) end--;
	return start === 0 && end === text.length ? text : text.slice(start, end);
}

/** `not text.strip()`. */
function isBlank(text: string, from = 0): boolean {
	for (let i = from; i < text.length; i++) if (!isSpace(text.charCodeAt(i))) return false;
	return true;
}

/** `len(text)` in Python: code points, a surrogate pair one. */
function codePoints(text: string): number {
	let count = text.length;
	for (let i = 0; i + 1 < text.length; i++) {
		if (isHighSurrogate(text.charCodeAt(i)) && isLowSurrogate(text.charCodeAt(i + 1))) {
			count--;
			i++;
		}
	}
	return count;
}

const isHighSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;

const DECIMAL_DIGIT = /\p{Nd}/u;

/**
 * A run of decimal digits, any script's, as ASCII. Unicode encodes each
 * script's digits as ten in a row from 0, so a digit's value is its distance
 * from the start of its run, modulo ten.
 */
function asciiDigits(text: string): string {
	if (/^[-.0-9]*$/.test(text)) return text;
	let out = "";
	for (const char of text) {
		const code = char.codePointAt(0) as number;
		if (code < 0x80) {
			out += char;
			continue;
		}
		let start = code;
		while (DECIMAL_DIGIT.test(String.fromCodePoint(start - 1))) start--;
		out += String((code - start) % 10);
	}
	return out;
}

// ---------------------------------------------------------------------------
// `html.unescape`

/** HTML's legacy names, which a reference may use without its `;`. */
const LEGACY =
	"AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil ETH Eacute Ecirc Egrave Euml GT " +
	"Iacute Icirc Igrave Iuml LT Ntilde Oacute Ocirc Ograve Oslash Otilde Ouml QUOT REG THORN " +
	"Uacute Ucirc Ugrave Uuml Yacute aacute acirc acute aelig agrave amp aring atilde auml brvbar " +
	"ccedil cedil cent copy curren deg divide eacute ecirc egrave eth euml frac12 frac14 frac34 " +
	"gt iacute icirc iexcl igrave iquest iuml laquo lt macr micro middot nbsp not ntilde oacute " +
	"ocirc ograve ordf ordm oslash otilde ouml para plusmn pound quot raquo reg sect shy sup1 " +
	"sup2 sup3 szlig thorn times uacute ucirc ugrave uml uuml yacute yen yuml";

/** HTML 4.01's named references, `&apos;` and the legacy upper-case ones: name, code point in hex. */
const NAMED =
	"AElig:c6 AMP:26 Aacute:c1 Acirc:c2 Agrave:c0 Alpha:391 Aring:c5 Atilde:c3 Auml:c4 Beta:392 " +
	"COPY:a9 Ccedil:c7 Chi:3a7 Dagger:2021 Delta:394 ETH:d0 Eacute:c9 Ecirc:ca Egrave:c8 " +
	"Epsilon:395 Eta:397 Euml:cb GT:3e Gamma:393 Iacute:cd Icirc:ce Igrave:cc Iota:399 Iuml:cf " +
	"Kappa:39a LT:3c Lambda:39b Mu:39c Ntilde:d1 Nu:39d OElig:152 Oacute:d3 Ocirc:d4 Ograve:d2 " +
	"Omega:3a9 Omicron:39f Oslash:d8 Otilde:d5 Ouml:d6 Phi:3a6 Pi:3a0 Prime:2033 Psi:3a8 QUOT:22 " +
	"REG:ae Rho:3a1 Scaron:160 Sigma:3a3 THORN:de Tau:3a4 Theta:398 Uacute:da Ucirc:db Ugrave:d9 " +
	"Upsilon:3a5 Uuml:dc Xi:39e Yacute:dd Yuml:178 Zeta:396 aacute:e1 acirc:e2 acute:b4 aelig:e6 " +
	"agrave:e0 alefsym:2135 alpha:3b1 amp:26 and:2227 ang:2220 apos:27 aring:e5 asymp:2248 " +
	"atilde:e3 auml:e4 bdquo:201e beta:3b2 brvbar:a6 bull:2022 cap:2229 ccedil:e7 cedil:b8 " +
	"cent:a2 chi:3c7 circ:2c6 clubs:2663 cong:2245 copy:a9 crarr:21b5 cup:222a curren:a4 " +
	"dArr:21d3 dagger:2020 darr:2193 deg:b0 delta:3b4 diams:2666 divide:f7 eacute:e9 ecirc:ea " +
	"egrave:e8 empty:2205 emsp:2003 ensp:2002 epsilon:3b5 equiv:2261 eta:3b7 eth:f0 euml:eb " +
	"euro:20ac exist:2203 fnof:192 forall:2200 frac12:bd frac14:bc frac34:be frasl:2044 gamma:3b3 " +
	"ge:2265 gt:3e hArr:21d4 harr:2194 hearts:2665 hellip:2026 iacute:ed icirc:ee iexcl:a1 " +
	"igrave:ec image:2111 infin:221e int:222b iota:3b9 iquest:bf isin:2208 iuml:ef kappa:3ba " +
	"lArr:21d0 lambda:3bb lang:27e8 laquo:ab larr:2190 lceil:2308 ldquo:201c le:2264 lfloor:230a " +
	"lowast:2217 loz:25ca lrm:200e lsaquo:2039 lsquo:2018 lt:3c macr:af mdash:2014 micro:b5 " +
	"middot:b7 minus:2212 mu:3bc nabla:2207 nbsp:a0 ndash:2013 ne:2260 ni:220b not:ac notin:2209 " +
	"nsub:2284 ntilde:f1 nu:3bd oacute:f3 ocirc:f4 oelig:153 ograve:f2 oline:203e omega:3c9 " +
	"omicron:3bf oplus:2295 or:2228 ordf:aa ordm:ba oslash:f8 otilde:f5 otimes:2297 ouml:f6 " +
	"para:b6 part:2202 permil:2030 perp:22a5 phi:3c6 pi:3c0 piv:3d6 plusmn:b1 pound:a3 prime:2032 " +
	"prod:220f prop:221d psi:3c8 quot:22 rArr:21d2 radic:221a rang:27e9 raquo:bb rarr:2192 " +
	"rceil:2309 rdquo:201d real:211c reg:ae rfloor:230b rho:3c1 rlm:200f rsaquo:203a rsquo:2019 " +
	"sbquo:201a scaron:161 sdot:22c5 sect:a7 shy:ad sigma:3c3 sigmaf:3c2 sim:223c spades:2660 " +
	"sub:2282 sube:2286 sum:2211 sup:2283 sup1:b9 sup2:b2 sup3:b3 supe:2287 szlig:df tau:3c4 " +
	"there4:2234 theta:3b8 thetasym:3d1 thinsp:2009 thorn:fe tilde:2dc times:d7 trade:2122 " +
	"uArr:21d1 uacute:fa uarr:2191 ucirc:fb ugrave:f9 uml:a8 upsih:3d2 upsilon:3c5 uuml:fc " +
	"weierp:2118 xi:3be yacute:fd yen:a5 yuml:ff zeta:3b6 zwj:200d zwnj:200c";

/** Each name as `html.entities.html5` keys it: with its `;`, and for a legacy one, without. */
const ENTITIES: ReadonlyMap<string, string> = (() => {
	const entities = new Map<string, string>();
	for (const pair of NAMED.split(" ")) {
		const [name, hex] = pair.split(":") as [string, string];
		entities.set(`${name};`, String.fromCodePoint(Number.parseInt(hex, 16)));
	}
	for (const name of LEGACY.split(" ")) entities.set(name, entities.get(`${name};`) as string);
	return entities;
})();

/** What a numeric reference to these reads as instead: the HTML standard's table. */
const INVALID_CHARREFS: ReadonlyMap<number, string> = new Map([
	[0x00, "�"],
	[0x0d, "\r"],
	[0x80, "€"],
	[0x81, "\x81"],
	[0x82, "‚"],
	[0x83, "ƒ"],
	[0x84, "„"],
	[0x85, "…"],
	[0x86, "†"],
	[0x87, "‡"],
	[0x88, "ˆ"],
	[0x89, "‰"],
	[0x8a, "Š"],
	[0x8b, "‹"],
	[0x8c, "Œ"],
	[0x8d, "\x8d"],
	[0x8e, "Ž"],
	[0x8f, "\x8f"],
	[0x90, "\x90"],
	[0x91, "‘"],
	[0x92, "’"],
	[0x93, "“"],
	[0x94, "”"],
	[0x95, "•"],
	[0x96, "–"],
	[0x97, "—"],
	[0x98, "˜"],
	[0x99, "™"],
	[0x9a, "š"],
	[0x9b, "›"],
	[0x9c, "œ"],
	[0x9d, "\x9d"],
	[0x9e, "ž"],
	[0x9f, "Ÿ"],
]);

/** Code points a numeric reference to is dropped: controls, noncharacters. */
function invalidCodePoint(code: number): boolean {
	return (
		(code >= 0x01 && code <= 0x08) ||
		code === 0x0b ||
		(code >= 0x0e && code <= 0x1f) ||
		(code >= 0x7f && code <= 0x9f) ||
		(code >= 0xfdd0 && code <= 0xfdef) ||
		(code & 0xfffe) === 0xfffe
	);
}

const CHARREF = /&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/gu;

/** A numeric reference's digits as a number, or past Unicode's last code point when they are many. */
function referenced(digits: string, radix: 10 | 16): number {
	const significant = digits.replace(/^0+/, "");
	return significant.length > (radix === 10 ? 7 : 6)
		? 0x110000
		: Number.parseInt(significant || "0", radix);
}

function charref(reference: string): string {
	if (reference.startsWith("#")) {
		const hex = reference[1] === "x" || reference[1] === "X";
		const digits = reference.slice(hex ? 2 : 1).replace(/;$/, "");
		const code = referenced(digits, hex ? 16 : 10);
		const instead = INVALID_CHARREFS.get(code);
		if (instead !== undefined) return instead;
		if ((code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) return "�";
		if (invalidCodePoint(code)) return "";
		return String.fromCodePoint(code);
	}
	const whole = ENTITIES.get(reference);
	if (whole !== undefined) return whole;
	// The longest name it starts with, as the standard reads one without its `;`.
	const units = Array.from(reference);
	for (let length = units.length - 1; length > 1; length--) {
		const known = ENTITIES.get(units.slice(0, length).join(""));
		if (known !== undefined) return known + units.slice(length).join("");
	}
	return `&${reference}`;
}

/** Python's `html.unescape`. */
function unescapeHtml(text: string): string {
	return text.includes("&")
		? text.replace(CHARREF, (_, reference: string) => charref(reference))
		: text;
}

// ---------------------------------------------------------------------------
// Python's `json`

/** `json.loads`, which also reads `NaN`, `Infinity` and `-Infinity`; undefined where it raises. */
function loadJson(text: string): { value: unknown } | undefined {
	if (text === "NaN") return { value: Number.NaN };
	if (text === "Infinity") return { value: Number.POSITIVE_INFINITY };
	if (text === "-Infinity") return { value: Number.NEGATIVE_INFINITY };
	try {
		return { value: JSON.parse(text) as unknown };
	} catch {
		return undefined;
	}
}

const JSON_SHORT: Readonly<Record<string, string>> = {
	"\\": "\\\\",
	'"': '\\"',
	"\b": "\\b",
	"\f": "\\f",
	"\n": "\\n",
	"\r": "\\r",
	"\t": "\\t",
};

/** A string as `json.dumps(…, ensure_ascii=False)` writes it: only quotes, backslashes and controls escaped. */
function dumpString(text: string): string {
	return `"${text.replace(
		// oxlint-disable-next-line no-control-regex -- the controls are what is escaped
		/[\x00-\x1f\\"]/g,
		(char) => JSON_SHORT[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	)}"`;
}

/**
 * A number as Python writes it: an integral one below 1e16 as an `int`, as
 * JSON's integers are read; any other as `repr` writes a float, as JSON's
 * `1e21` is read (an integer that large is past exact here anyway).
 */
function dumpNumber(value: number): string {
	if (Number.isNaN(value)) return "NaN";
	if (value === Number.POSITIVE_INFINITY) return "Infinity";
	if (value === Number.NEGATIVE_INFINITY) return "-Infinity";
	const size = Math.abs(value);
	if (Number.isInteger(value) && size < 1e16) return String(value === 0 ? 0 : value);
	// `repr` writes 1e-4 to 1e16 out, and the rest with an exponent of two digits at least.
	if (size >= 1e-4 && size < 1e16) return String(value);
	const [mantissa, exponent] = value.toExponential().split("e") as [string, string];
	const power = Number(exponent);
	return `${mantissa}e${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`;
}

/** Strings by code point, as Python's `sorted` orders them. */
function byCodePoint(a: string, b: string): number {
	const left = Array.from(a);
	const right = Array.from(b);
	for (let i = 0; i < Math.min(left.length, right.length); i++) {
		const difference = (left[i]?.codePointAt(0) ?? 0) - (right[i]?.codePointAt(0) ?? 0);
		if (difference !== 0) return difference;
	}
	return left.length - right.length;
}

/**
 * A prop's value as `json.dumps(…, ensure_ascii=False, separators=(",",
 * ":"))` writes it, every object's keys sorted, as
 * `_sort_markdown_component_props` sorts them.
 */
function dumpSorted(value: unknown): string {
	if (value === null || value === undefined) return "null";
	if (value === true) return "true";
	if (value === false) return "false";
	if (typeof value === "number") return dumpNumber(value);
	if (typeof value === "string") return dumpString(value);
	if (Array.isArray(value)) return `[${value.map(dumpSorted).join(",")}]`;
	const record = value as Record<string, unknown>;
	return `{${Object.keys(record)
		.sort(byCodePoint)
		.map((key) => `${dumpString(key)}:${dumpSorted(record[key])}`)
		.join(",")}}`;
}

// ---------------------------------------------------------------------------
// The scanner

/** A scan reads at most this many lines of a tag, and this many characters (code points). */
export const MAX_COMPONENT_LINES = 1_000;
export const MAX_COMPONENT_CHARACTERS = 256 * 1024;

const COMPONENT_START = new RegExp(`^<[A-Z][A-Za-z0-9]*(?:[${SPACE_CLASS}]|>|/)`, "u");
const ESCAPED_COMPONENT_START = new RegExp(`^\\\\<[A-Z][A-Za-z0-9]*(?:[${SPACE_CLASS}]|>|/)`, "u");
const TAG_NAME = /^<([A-Z][A-Za-z0-9]*)/;
const PROP_NAME = /[A-Za-z_][A-Za-z0-9_-]*/y;
const RAW_PROP_VALUE = new RegExp(`[^${SPACE_CLASS}/>]+`, "uy");
const NUMBER = /^-?\p{Nd}+(?:\.\p{Nd}+)?$/u;
const INLINE_ESCAPABLE = new Set("\\`*_~[]()<>#+-.|!");

const QUOTE = 0x22;
const APOSTROPHE = 0x27;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const EQUALS = 0x3d;
const GREATER = 0x3e;
const BACKSLASH = 0x5c;

/** PostHog's line split: `\r\n` and `\r` are `\n` first. */
function splitLines(markdown: string): string[] {
	return markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
}

/** Where a fenced code block that opens on this line ends: after its closing fence, or at the end. */
function codeBlockEnd(lines: readonly string[], lineIndex: number): number {
	for (let next = lineIndex + 1; next < lines.length; next++) {
		if (strip(lines[next] as string).startsWith("```")) return next + 1;
	}
	return lines.length;
}

/** `_unescape_markdown_inline_source`: the editor's backslashes taken off. */
function unescapeInline(source: string): string {
	let out = "";
	for (let i = 0; i < source.length; i++) {
		const char = source[i] as string;
		const next = source[i + 1];
		if (char === "\\" && next !== undefined && INLINE_ESCAPABLE.has(next)) {
			out += next;
			i++;
		} else out += char;
	}
	return out;
}

interface ScanState {
	quote: number | null;
	expressionDepth: number;
	escapeNext: boolean;
	awaitingPropValue: boolean;
	openingTagClosed: boolean;
}

/** `_advance_markdown_component_scan`, a UTF-16 unit at a time: what it looks for is ASCII. */
function advance(state: ScanState, code: number): void {
	if (state.quote !== null) {
		if (state.escapeNext) state.escapeNext = false;
		else if (code === BACKSLASH) state.escapeNext = true;
		else if (code === state.quote) state.quote = null;
		return;
	}
	if (state.expressionDepth > 0) {
		if (code === APOSTROPHE || code === QUOTE) state.quote = code;
		else if (code === OPEN_BRACE) state.expressionDepth++;
		else if (code === CLOSE_BRACE) state.expressionDepth--;
		return;
	}
	if (state.awaitingPropValue) {
		if (isSpace(code)) return;
		state.awaitingPropValue = false;
		if (code === APOSTROPHE || code === QUOTE) {
			state.quote = code;
			return;
		}
		if (code === OPEN_BRACE) {
			state.expressionDepth = 1;
			return;
		}
	}
	if (code === EQUALS) state.awaitingPropValue = true;
	else if (code === GREATER) state.openingTagClosed = true;
}

interface Scan {
	raw: string;
	next: number;
	found: boolean;
}

/**
 * `_scan_markdown_component_block`: the tag's lines until its terminator,
 * or, where there is none, up to its first blank line.
 */
function scanComponent(
	lines: readonly string[],
	lineIndex: number,
	tag: string,
	recover: boolean,
): Scan {
	const raw: string[] = [];
	const state: ScanState = {
		quote: null,
		expressionDepth: 0,
		escapeNext: false,
		awaitingPropValue: false,
		openingTagClosed: false,
	};
	const closing = `</${tag}>`;
	let characters = 0;
	let next = lineIndex;
	let fallbackLines: number | null = null;
	let fallbackNext: number | null = null;
	const limit = Math.min(lines.length, lineIndex + MAX_COMPONENT_LINES);
	const found = () => ({ raw: strip(raw.join("\n")), next: next + 1, found: true });

	while (next < limit) {
		const line = recover ? unescapeInline(lines[next] as string) : (lines[next] as string);
		const blank = isBlank(line);
		if (next > lineIndex && blank && fallbackNext === null) {
			fallbackLines = raw.length;
			fallbackNext = next;
		}
		if (next > lineIndex && blank && state.quote === null && state.expressionDepth === 0) break;
		const separator = raw.length > 0 ? 1 : 0;
		const length = codePoints(line);
		if (raw.length > 0 && characters + separator + length > MAX_COMPONENT_CHARACTERS) break;
		characters += separator + length;
		raw.push(line);

		for (let i = 0; i < line.length; i++) {
			if (state.openingTagClosed) {
				if (line.startsWith(closing, i) && isBlank(line, i + closing.length)) return found();
				continue;
			}
			if (
				state.quote === null &&
				state.expressionDepth === 0 &&
				line.startsWith("/>", i) &&
				isBlank(line, i + 2)
			) {
				return found();
			}
			advance(state, line.charCodeAt(i));
		}
		// The newline joining this line to the next ends a pending escape in a quoted value.
		if (state.quote !== null && state.escapeNext) state.escapeNext = false;
		next++;
	}
	return {
		raw: strip((fallbackLines === null ? raw : raw.slice(0, fallbackLines)).join("\n")),
		next: fallbackNext ?? next,
		found: false,
	};
}

/**
 * Whether a tag's source is a whole tag, PostHog's
 * `^<([A-Z][A-Za-z0-9]*)([\s\S]*?)(?:/>|>[\s\S]*</\1>)$`, and its name and
 * props' source as that regex's groups take them. Matched in one pass: the
 * regex's name backtracks, so `<AB>x</A>` is the tag `A` with the source
 * `B`, and so it is here.
 */
function wholeTag(raw: string): { tag: string; source: string } | null {
	if (!/^<[A-Z]/.test(raw)) return null;
	let nameEnd = 2;
	while (nameEnd < raw.length && /[A-Za-z0-9]/.test(raw[nameEnd] as string)) nameEnd++;
	// Self-closing: the longest name, its source to the `/>`.
	if (raw.endsWith("/>")) return { tag: raw.slice(1, nameEnd), source: raw.slice(nameEnd, -2) };
	// Closed by a name: only that name can match, and only if the tag opens with it.
	if (!raw.endsWith(">")) return null;
	let start = raw.length - 1;
	while (start > 0 && /[A-Za-z0-9]/.test(raw[start - 1] as string)) start--;
	const name = raw.slice(start, -1);
	if (name === "" || !raw.startsWith("</", start - 2) || name.length > nameEnd - 1) return null;
	if (raw.slice(1, 1 + name.length) !== name) return null;
	const open = raw.indexOf(">", 1 + name.length);
	if (open === -1 || open + 1 > start - 2) return null;
	return { tag: name, source: raw.slice(1 + name.length, open) };
}

interface Block {
	tag: string;
	raw: string;
	/** The line it starts on. */
	line: number;
	/** The line after it. */
	next: number;
}

/** `_read_markdown_component_block`: the tag opening on this line, if one does. */
function readComponent(lines: readonly string[], lineIndex: number): Omit<Block, "line"> | null {
	let first = strip(lines[lineIndex] as string);
	if (!first.startsWith("<") && !first.startsWith("\\<")) return null;
	const recover = ESCAPED_COMPONENT_START.test(first);
	if (recover) first = unescapeInline(first);
	if (!COMPONENT_START.test(first)) return null;
	const tag = TAG_NAME.exec(first)?.[1];
	if (tag === undefined) return null;
	const scan = scanComponent(lines, lineIndex, tag, recover);
	if (recover && scan.next <= lineIndex + 1) return null;
	if (!scan.found) return wholeTag(first) ? { tag, raw: first, next: lineIndex + 1 } : null;
	return { tag, raw: scan.raw, next: scan.next };
}

/** `_iter_markdown_component_blocks`: every tag outside fenced code, in order. */
function componentBlocks(markdown: string): Block[] {
	const lines = splitLines(markdown);
	const blocks: Block[] = [];
	let line = 0;
	while (line < lines.length) {
		if (strip(lines[line] as string).startsWith("```")) {
			line = codeBlockEnd(lines, line);
			continue;
		}
		const block = readComponent(lines, line);
		if (!block) {
			line++;
			continue;
		}
		blocks.push({ ...block, line });
		line = block.next;
	}
	return blocks;
}

// ---------------------------------------------------------------------------
// Props

/** A prop set as its own property, whatever its name: `__proto__` is a prop name like any other. */
function setProp(props: Record<string, unknown>, name: string, value: unknown): void {
	Object.defineProperty(props, name, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

/** A prop of the tag's own, never one an object inherits. */
export function propOf(props: Record<string, unknown>, name: string): unknown {
	return Object.hasOwn(props, name) ? props[name] : undefined;
}

/** `_parse_markdown_expression_value`: a literal, a number, JSON, or the text as it is. */
function expressionValue(raw: string): unknown {
	const trimmed = strip(raw);
	const unwrapped =
		trimmed.startsWith("{") && trimmed.endsWith("}") ? strip(trimmed.slice(1, -1)) : trimmed;
	if (unwrapped === "true") return true;
	if (unwrapped === "false") return false;
	if (unwrapped === "null") return null;
	if (NUMBER.test(unwrapped)) {
		const number = Number(asciiDigits(unwrapped));
		return number === 0 && !unwrapped.includes(".") ? 0 : number;
	}
	const parsed = loadJson(unwrapped);
	return parsed === undefined ? trimmed : parsed.value;
}

/** Whether a quote at this index has an odd run of backslashes before it. */
function escapedQuote(source: string, index: number): boolean {
	let backslashes = 0;
	for (let i = index - 1; i >= 0 && source.charCodeAt(i) === BACKSLASH; i--) backslashes++;
	return backslashes % 2 === 1;
}

/** `_read_balanced_markdown_expression`: `{…}` to its matching brace, quotes skipped. */
function balanced(source: string, index: number): { text: string; next: number } | null {
	let depth = 0;
	let quote: number | null = null;
	for (let next = index; next < source.length; next++) {
		const code = source.charCodeAt(next);
		if (quote !== null) {
			if (code === quote && !escapedQuote(source, next)) quote = null;
			continue;
		}
		if (code === APOSTROPHE || code === QUOTE) {
			quote = code;
			continue;
		}
		if (code === OPEN_BRACE) depth++;
		if (code === CLOSE_BRACE) {
			depth--;
			if (depth === 0) return { text: source.slice(index, next + 1), next: next + 1 };
		}
	}
	return null;
}

/** `_read_markdown_component_prop_value`: a value and where reading resumes. */
function propValue(source: string, index: number): [unknown, number] {
	const first = source.charCodeAt(index);
	if (first === QUOTE || first === APOSTROPHE) {
		let value = "";
		let next = index + 1;
		while (next < source.length) {
			const code = source.charCodeAt(next);
			if (code === BACKSLASH && next + 1 < source.length) {
				value += source[next + 1];
				next += 2;
				continue;
			}
			if (code === first) {
				if (first === QUOTE) {
					const parsed = loadJson(source.slice(index, next + 1));
					if (typeof parsed?.value === "string") return [unescapeHtml(parsed.value), next + 1];
				}
				return [unescapeHtml(value), next + 1];
			}
			value += source[next];
			next++;
		}
		return [null, next];
	}
	if (first === OPEN_BRACE) {
		const expression = balanced(source, index);
		if (!expression) return [null, source.length];
		return [expressionValue(expression.text), expression.next];
	}
	RAW_PROP_VALUE.lastIndex = index;
	const raw = RAW_PROP_VALUE.exec(source)?.[0] ?? "";
	return [expressionValue(raw), index + raw.length];
}

function skipSpace(source: string, index: number): number {
	let at = index;
	while (at < source.length && isSpace(source.charCodeAt(at))) at++;
	return at;
}

/** `_is_markdown_notebook_prop_value`: anything JSON holds. */
function isPropValue(value: unknown): boolean {
	if (value === null || ["string", "number", "boolean"].includes(typeof value)) return true;
	if (Array.isArray(value)) return value.every(isPropValue);
	return typeof value === "object" && Object.values(value as object).every(isPropValue);
}

/** `_parse_markdown_component_props`: a tag's props, by name, in the order written. */
function parseProps(raw: string): Record<string, unknown> {
	const match = wholeTag(raw);
	const props: Record<string, unknown> = {};
	if (!match) return props;
	const { source } = match;
	let index = 0;
	while (index < source.length) {
		index = skipSpace(source, index);
		if (index >= source.length) break;
		PROP_NAME.lastIndex = index;
		const name = PROP_NAME.exec(source)?.[0];
		if (name === undefined) break;
		index = skipSpace(source, index + name.length);
		if (index >= source.length || source.charCodeAt(index) !== EQUALS) {
			setProp(props, name, true);
			continue;
		}
		const [value, next] = propValue(source, skipSpace(source, index + 1));
		index = next;
		if (isPropValue(value)) setProp(props, name, value);
	}
	return props;
}

// ---------------------------------------------------------------------------
// Stable ids

/** `_hash_markdown_node_id_seed`: djb2 with xor over UTF-16 code units, in base 36. */
function hashSeed(value: string): string {
	let hash = 5381;
	for (let i = 0; i < value.length; i++) hash = (Math.imul(hash, 33) ^ value.charCodeAt(i)) >>> 0;
	return hash.toString(36);
}

/** `_get_markdown_component_fingerprint`. */
function fingerprintOf(tag: string, props: Record<string, unknown>): string {
	return `{"type":"component","tagName":${dumpString(tag)},"props":${dumpSorted(props)}}`;
}

/** `_create_stable_markdown_node_id`: the id PostHog gives a tag without a `nodeId`. */
function stableNodeId(fingerprint: string, occurrence: number): string {
	return `mdn-${hashSeed(fingerprint)}-${occurrence}`;
}

// ---------------------------------------------------------------------------
// Components, and what they refer to

/** A component tag in a notebook's markdown. */
export interface MarkdownComponent {
	/** Its name: `Recording`, `Insight`, `Query`, or any other. */
	tag: string;
	/** Its props: strings, JSON values, `true` for a bare name; a malformed one's as far as they parse. */
	props: Record<string, unknown>;
	/** Its source, as written, trimmed; an escaped one's read back. */
	raw: string;
	/** The line it starts on, from 0, lines split at `\n`, `\r\n` and `\r`. */
	line: number;
}

/** Every component tag outside fenced code, in order, as PostHog's scanner finds them. */
export function markdownComponents(markdown: string): MarkdownComponent[] {
	return componentBlocks(markdown).map(({ tag, raw, line }) => ({
		tag,
		props: parseProps(raw),
		raw,
		line,
	}));
}

/** The tag whose `query` is a saved insight's when it is a `SavedInsightNode`. */
const QUERY_TAG = "Query";
const SAVED_INSIGHT_KIND = "SavedInsightNode";

/** `_coerce_query_attr`: a query, or JSON text of one, as an object. */
function queryObject(raw: unknown): Record<string, unknown> | null {
	if (typeof raw === "string") {
		const parsed = loadJson(raw);
		raw = parsed?.value;
	}
	return raw !== null && typeof raw === "object" && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: null;
}

/** A `<Query>` and the id the editor knows it by. */
interface QueryTag {
	component: Block;
	props: Record<string, unknown>;
	nodeId: string;
}

/** Each `<Query>`, with its `nodeId`, or the one PostHog derives from its props and its occurrence. */
function queryTags(markdown: string): QueryTag[] {
	const occurrences = new Map<string, number>();
	const tags: QueryTag[] = [];
	for (const component of componentBlocks(markdown)) {
		if (component.tag !== QUERY_TAG) continue;
		const props = parseProps(component.raw);
		const fingerprint = fingerprintOf(component.tag, props);
		const occurrence = occurrences.get(fingerprint) ?? 0;
		occurrences.set(fingerprint, occurrence + 1);
		const explicit = propOf(props, "nodeId");
		tags.push({
			component,
			props,
			nodeId:
				typeof explicit === "string" && explicit !== ""
					? explicit
					: stableNodeId(fingerprint, occurrence),
		});
	}
	return tags;
}

/** `iter_markdown_query_nodes`: each `<Query>` whose `query` is an object, or JSON text of one. */
export function markdownQueryNodes(
	markdown: string,
): Array<{ nodeId: string; query: Record<string, unknown> }> {
	return queryTags(markdown).flatMap(({ props, nodeId }) => {
		const query = queryObject(propOf(props, "query"));
		return query ? [{ nodeId, query }] : [];
	});
}

/** The markdown half of `extract_inline_query_nodes`: the queries that are not saved insights. */
export function inlineQueryNodes(
	markdown: string,
): Array<{ nodeId: string; query: Record<string, unknown> }> {
	return markdownQueryNodes(markdown).filter(({ query }) => query.kind !== SAVED_INSIGHT_KIND);
}

/**
 * The markdown half of `extract_referenced_insight_short_ids`: the short ids
 * of the saved insights `<Query>` tags hold, each once, in order. An
 * `<Insight id>` tag is not one of them, as in PostHog, whose sharing
 * leaves those out; `notebookReferences` names both.
 */
export function referencedInsightShortIds(markdown: string): string[] {
	const ids = new Set<string>();
	for (const { query } of markdownQueryNodes(markdown)) {
		if (query.kind !== SAVED_INSIGHT_KIND) continue;
		if (typeof query.shortId === "string" && query.shortId !== "") ids.add(query.shortId);
	}
	return [...ids];
}

/**
 * Every `<Query>`, in order, for a save to check: its `nodeId` as PostHog
 * reads or derives it, its `query` as an object where it is one or JSON
 * text of one, and otherwise as written (null when it has none). Unlike
 * PostHog's iterator, which skips a `<Query>` whose query is not an object,
 * this lists it, so that it can be refused.
 */
export function inlineQueries(
	markdown: string,
): Array<{ nodeId: string | null; query: unknown; line: number }> {
	return queryTags(markdown).map(({ component, props, nodeId }) => {
		const written = propOf(props, "query");
		return { nodeId, query: queryObject(written) ?? written ?? null, line: component.line };
	});
}

/**
 * The node type each tag PostHog's notebooks render is, `ph-` taken off:
 * `MARKDOWN_TAG_TO_NOTEBOOK_NODE_TYPE` in
 * `frontend/src/scenes/notebooks/Notebook/markdownNotebookRegistry.tsx`
 * (lines 164-201) and `NotebookNodeType` in
 * `frontend/src/scenes/notebooks/types.ts` (lines 46-86). One exception:
 * PostHog renders `<Insight id>` as a `ph-query` holding a
 * `SavedInsightNode`; here it is `insight`, and `query:<id>` is meant to
 * find it too.
 */
export const NOTEBOOK_TAG_TYPES: Readonly<Record<string, string>> = {
	Query: "query",
	Insight: "insight",
	Dashboard: "dashboard-widget",
	Action: "action",
	Workflow: "workflow",
	PythonV2: "python-v2",
	SQLV2: "sql-v2",
	Widget: "generated-widget",
	Recording: "recording",
	RecordingPlaylist: "recording-playlist",
	FeatureFlag: "feature-flag",
	FeatureFlagCodeExample: "feature-flag-code-example",
	Experiment: "experiment",
	EarlyAccessFeature: "early-access-feature",
	Survey: "survey",
	Person: "person",
	Group: "group",
	Cohort: "cohort",
	Backlink: "backlink",
	ReplayTimestamp: "replay-timestamp",
	Image: "image",
	PersonFeed: "person-feed",
	PersonProperties: "person-properties",
	GroupProperties: "group-properties",
	Map: "map",
	Embed: "embed",
	Latex: "latex",
	TaskCreate: "task-create",
	LLMTrace: "llm-trace",
	Issues: "issues",
	ErrorTrackingIssue: "error-tracking-issue",
	UsageMetrics: "usage-metrics",
	ZendeskTickets: "zendesk-tickets",
	RelatedGroups: "related-groups",
	CustomerJourney: "customer-journey",
	SupportTickets: "support-tickets",
};

/** The tags that hold content rather than point at anything: cells, AI widgets, images, maps, embeds, LaTeX. */
export const CONTENT_TAGS: ReadonlySet<string> = new Set([
	"PythonV2",
	"SQLV2",
	"Widget",
	"Image",
	"Map",
	"Embed",
	"Latex",
]);

/** The tags whose `id` is a group's key, beside its `groupTypeIndex`. */
const GROUP_TAGS: ReadonlySet<string> = new Set(["Group", "RelatedGroups"]);

/** A tag PostHog renders, and what it names. */
export interface NotebookReference {
	tag: string;
	/** Its node type, `ph-` taken off: what `contains` names it by. */
	type: string;
	/**
	 * What it names, as text, a number as its decimal digits: its `id`, a
	 * `<ReplayTimestamp>`'s `sessionRecordingId`, a `<Query>`'s saved
	 * insight's short id. Null where it names nothing it can be found by.
	 */
	id: string | null;
	/** A group's type, for `<Group>` and `<RelatedGroups>`. */
	group_type_index?: number;
}

/** A prop as an id: a string as it is, a number as its digits; nothing else names anything. */
function idText(value: unknown): string | null {
	if (typeof value === "string") return value === "" ? null : value;
	if (typeof value === "number" && Number.isFinite(value)) return dumpNumber(value);
	return null;
}

function referenceOf(component: MarkdownComponent): NotebookReference | null {
	const type = NOTEBOOK_TAG_TYPES[component.tag];
	if (type === undefined || !Object.hasOwn(NOTEBOOK_TAG_TYPES, component.tag)) return null;
	const { tag, props } = component;
	let id: string | null;
	if (tag === QUERY_TAG) {
		const query = queryObject(propOf(props, "query"));
		id = query?.kind === SAVED_INSIGHT_KIND ? idText(query.shortId) : null;
	} else if (tag === "ReplayTimestamp") id = idText(propOf(props, "sessionRecordingId"));
	else id = idText(propOf(props, "id"));
	const reference: NotebookReference = { tag, type, id };
	if (GROUP_TAGS.has(tag)) {
		const index = propOf(props, "groupTypeIndex");
		const number = typeof index === "string" && /^[0-9]+$/.test(index) ? Number(index) : index;
		if (typeof number === "number" && Number.isSafeInteger(number) && number >= 0) {
			reference.group_type_index = number;
		}
	}
	return reference;
}

function unique(references: Array<NotebookReference | null>): NotebookReference[] {
	const seen = new Set<string>();
	const out: NotebookReference[] = [];
	for (const reference of references) {
		if (!reference) continue;
		const key = JSON.stringify([reference.type, reference.id, reference.group_type_index ?? null]);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(reference);
	}
	return out;
}

/**
 * Every tag PostHog renders, content included, each once by its type and
 * id, in order: what a `contains` filter of a type finds a notebook by
 * (`image`, `sql-v2`, as PostHog's notebook list offers them).
 */
export function notebookNodes(markdown: string): NotebookReference[] {
	return unique(markdownComponents(markdown).map(referenceOf));
}

/**
 * What a notebook refers to: each tag that points at something — an
 * insight, a recording, a flag, a person — each once by its type and id,
 * in order. A tag that would but names nothing has a null `id`; content
 * tags and tags PostHog does not render name nothing.
 */
export function notebookReferences(markdown: string): NotebookReference[] {
	return notebookNodes(markdown).filter((reference) => !CONTENT_TAGS.has(reference.tag));
}

// ---------------------------------------------------------------------------
// The diff a save is published as

/** Over this many bytes of UTF-8, a save publishes no diff, and those behind it read again. */
export const MAX_PUBLISHED_DIFF_BYTES = 64 * 1024;

/** One replaced span, its offsets in UTF-16 code units: `base.slice(0, start) + text + base.slice(end)`. */
export interface TextChange {
	start: number;
	end: number;
	text: string;
}

/**
 * `utf16_single_span_diff`: the one span that turns `base` into `next`,
 * between their longest common prefix and suffix, never splitting a
 * surrogate pair. Null when they are equal.
 */
export function utf16SingleSpanDiff(base: string, next: string): TextChange | null {
	if (base === next) return null;
	const shorter = Math.min(base.length, next.length);
	let prefix = 0;
	while (prefix < shorter && base.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
	if (prefix > 0 && isHighSurrogate(base.charCodeAt(prefix - 1))) prefix--;
	const most = shorter - prefix;
	let suffix = 0;
	while (
		suffix < most &&
		base.charCodeAt(base.length - suffix - 1) === next.charCodeAt(next.length - suffix - 1)
	) {
		suffix++;
	}
	if (suffix > 0 && isLowSurrogate(next.charCodeAt(next.length - suffix))) suffix--;
	return {
		start: prefix,
		end: base.length - suffix,
		text: next.slice(prefix, next.length - suffix),
	};
}

/** An offset as Python's `isinstance(…, int)` takes one: a bool is an int there. */
const offset = (value: unknown): number | null =>
	typeof value === "boolean" ? Number(value) : Number.isInteger(value) ? (value as number) : null;

/**
 * `apply_utf16_text_changes`: spans applied, ascending and not
 * overlapping, each within `base`; null where one is not, or is not a
 * span. A lone surrogate is kept as it is, as `surrogatepass` keeps it.
 */
export function applyUtf16TextChanges(base: string, changes: readonly unknown[]): string | null {
	let out = "";
	let cursor = 0;
	for (const change of changes) {
		if (change === null || typeof change !== "object") return null;
		const { start: rawStart, end: rawEnd, text } = change as Record<string, unknown>;
		const start = offset(rawStart);
		const end = offset(rawEnd);
		if (start === null || end === null || typeof text !== "string") return null;
		if (start < cursor || start > end || end > base.length) return null;
		out += base.slice(cursor, start) + text;
		cursor = end;
	}
	return out + base.slice(cursor);
}

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

/** `markdown_crc`: CRC-32 (zlib's) of the text's UTF-16-LE bytes, unsigned. */
export function markdownCrc(text: string): number {
	let crc = 0xffffffff;
	for (let i = 0; i < text.length; i++) {
		const unit = text.charCodeAt(i);
		crc = (CRC_TABLE[(crc ^ unit) & 0xff] as number) ^ (crc >>> 8);
		crc = (CRC_TABLE[(crc ^ (unit >>> 8)) & 0xff] as number) ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** Bytes of UTF-8, a lone surrogate written as U+FFFD is. */
function utf8Length(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const unit = text.charCodeAt(i);
		if (unit < 0x80) bytes += 1;
		else if (unit < 0x800) bytes += 2;
		else if (isHighSurrogate(unit) && isLowSurrogate(text.charCodeAt(i + 1))) {
			bytes += 4;
			i++;
		} else bytes += 3;
	}
	return bytes;
}

/**
 * `build_markdown_update_diff`, over the markdown itself: the change from
 * `previous` to `next` and the CRC-32 of `previous`, which a client checks
 * before applying it. Null when nothing changed, or when the change is over
 * 64 KiB, and those behind read the notebook again.
 */
export function buildMarkdownUpdateDiff(
	previous: string,
	next: string,
): { changes: TextChange[]; base_crc: number } | null {
	const change = utf16SingleSpanDiff(previous, next);
	if (change === null || utf8Length(change.text) > MAX_PUBLISHED_DIFF_BYTES) return null;
	return { changes: [change], base_crc: markdownCrc(previous) };
}

/**
 * `get_markdown_notebook_markdown`: the markdown of PostHog's stored
 * notebook document, `{"type": "doc", "content": [{"type":
 * "ph-markdown-notebook", "attrs": {"markdown": …}}]}`; null for anything
 * else, a rich-text document among them.
 */
export function markdownOfNotebookContent(content: unknown): string | null {
	if (content === null || typeof content !== "object" || Array.isArray(content)) return null;
	const nodes = (content as Record<string, unknown>).content;
	if (!Array.isArray(nodes) || nodes.length !== 1) return null;
	const node = nodes[0] as unknown;
	if (node === null || typeof node !== "object" || Array.isArray(node)) return null;
	if ((node as Record<string, unknown>).type !== "ph-markdown-notebook") return null;
	const attrs = (node as Record<string, unknown>).attrs;
	if (attrs === null || typeof attrs !== "object" || Array.isArray(attrs)) return null;
	const markdown = (attrs as Record<string, unknown>).markdown;
	return typeof markdown === "string" ? markdown : null;
}
