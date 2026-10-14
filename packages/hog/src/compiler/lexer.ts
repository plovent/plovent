/**
 * The Hog lexer: PostHog's hand-written HogQL lexer (`rust/hogql/parser/src/lex.rs`)
 * in TypeScript, which matches the ANTLR grammar's tokens. Offsets are
 * UTF-16 indices into the source.
 *
 * Keywords are case-insensitive and come out as `kw:<name>` kinds, with
 * PostHog's aliases folded in (`asc` is `kw:ascending`, `infinity` is
 * `kw:inf`, `yyyy` is `kw:year`).
 */

import { HogSyntaxError } from "./errors.ts";

export const KEYWORDS = [
	"all",
	"and",
	"anti",
	"any",
	"array",
	"as",
	"ascending",
	"asof",
	"between",
	"both",
	"by",
	"case",
	"cast",
	"catch",
	"cohort",
	"collate",
	"columns",
	"cross",
	"cube",
	"current",
	"date",
	"day",
	"desc",
	"descending",
	"distinct",
	"else",
	"end",
	"except",
	"exclude",
	"extract",
	"false",
	"fill",
	"filter",
	"final",
	"finally",
	"first",
	"fn",
	"following",
	"for",
	"from",
	"full",
	"fun",
	"group",
	"grouping",
	"having",
	"hour",
	"id",
	"if",
	"ignore",
	"ilike",
	"in",
	"include",
	"inf",
	"inner",
	"interpolate",
	"intersect",
	"interval",
	"is",
	"join",
	"key",
	"lambda",
	"last",
	"leading",
	"left",
	"let",
	"like",
	"limit",
	"local",
	"materialized",
	"minute",
	"month",
	"name",
	"nan",
	"natural",
	"not",
	"null",
	"nulls",
	"offset",
	"on",
	"or",
	"order",
	"outer",
	"over",
	"partition",
	"pivot",
	"positional",
	"preceding",
	"prewhere",
	"qualify",
	"quarter",
	"range",
	"recursive",
	"replace",
	"return",
	"right",
	"rollup",
	"row",
	"rows",
	"sample",
	"second",
	"select",
	"semi",
	"sets",
	"settings",
	"step",
	"substring",
	"then",
	"throw",
	"ties",
	"time",
	"timestamp",
	"to",
	"top",
	"totals",
	"trailing",
	"trim",
	"true",
	"truncate",
	"try",
	"try_cast",
	"unbounded",
	"union",
	"unpivot",
	"using",
	"values",
	"week",
	"when",
	"where",
	"while",
	"window",
	"with",
	"within",
	"year",
	"zone",
] as const;

export type Keyword = (typeof KEYWORDS)[number];

const KEYWORD_TABLE = new Map<string, Keyword>([
	...KEYWORDS.map((keyword) => [keyword, keyword] as const),
	["asc", "ascending"],
	["infinity", "inf"],
	["yyyy", "year"],
]);

export type TokenKind =
	| "Ident"
	| "QuotedIdent"
	| "Number"
	| "String"
	| "TemplateString"
	| "LParen"
	| "RParen"
	| "LBracket"
	| "RBracket"
	| "LBrace"
	| "RBrace"
	| "Comma"
	| "Dot"
	| "Colon"
	| "Semicolon"
	| "QMark"
	| "Hash"
	| "LtSlash"
	| "SlashGt"
	| "Plus"
	| "Dash"
	| "Asterisk"
	| "Slash"
	| "Percent"
	| "Concat"
	/** `=` */
	| "EqDouble"
	/** `==` */
	| "EqSingle"
	| "NotEq"
	| "Lt"
	| "LtEq"
	| "Gt"
	| "GtEq"
	| "NullSafeEq"
	| "RegexSingle"
	| "RegexDouble"
	| "NotRegex"
	| "IRegexSingle"
	| "IRegexDouble"
	| "NotIRegex"
	| "Arrow"
	| "DoubleColon"
	| "ColonEquals"
	| "Nullish"
	| "NullProperty"
	| `kw:${Keyword}`
	| "Eof";

export interface Token {
	kind: TokenKind;
	start: number;
	end: number;
}

export function isKeyword(kind: TokenKind): kind is `kw:${Keyword}` {
	return kind.startsWith("kw:");
}

const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";
const isHexDigit = (c: string | undefined) => c !== undefined && /^[0-9a-fA-F]$/.test(c);
const isIdentStart = (c: string | undefined) => c !== undefined && /^[a-zA-Z_$]$/.test(c);
const isIdentPart = (c: string | undefined) => c !== undefined && /^[a-zA-Z0-9_$]$/.test(c);
// Rust's `is_ascii_whitespace` (space, \t, \n, \f, \r) plus the vertical tab,
// and Unicode `White_Space` with the byte-order mark beyond ASCII.
const isWhitespace = (c: string) =>
	c === " " ||
	c === "\t" ||
	c === "\n" ||
	c === "\f" ||
	c === "\r" ||
	c === "\v" ||
	(c.charCodeAt(0) >= 0x80 && (/^\s$/u.test(c) || c === "\u0085" || c === "﻿"));

const STRING_ESCAPES = new Set([
	"b",
	"B",
	"f",
	"F",
	"r",
	"R",
	"n",
	"N",
	"t",
	"T",
	"0",
	"a",
	"A",
	"v",
	"V",
	"\\",
]);

export class Lexer {
	readonly src: string;
	pos: number;

	constructor(src: string, pos: number) {
		this.src = src;
		this.pos = pos;
	}

	next(): Token {
		this.skipTrivia();
		const start = this.pos;
		const c = this.src[start];
		if (c === undefined) return { kind: "Eof", start, end: start };
		const kind = this.lexToken(c, start);
		if (kind === null) return this.next();
		return { kind, start, end: this.pos };
	}

	/** One token's kind, or null where it was a comment to skip. */
	private lexToken(c: string, start: number): TokenKind | null {
		const at = (ahead: number) => this.src[this.pos + ahead];
		const take = (length: number, kind: TokenKind): TokenKind => {
			this.pos += length;
			return kind;
		};
		switch (c) {
			case "(":
				return take(1, "LParen");
			case ")":
				return take(1, "RParen");
			case "[":
				return take(1, "LBracket");
			case "]":
				return take(1, "RBracket");
			case "{":
				return take(1, "LBrace");
			case "}":
				return take(1, "RBrace");
			case ",":
				return take(1, "Comma");
			case ";":
				return take(1, "Semicolon");
			case "#":
				// `#1` is a positional reference; any other `#` opens a comment.
				if (isDigit(at(1))) return take(1, "Hash");
				this.skipLineComment();
				return null;
			case ".":
				return take(1, "Dot");
			case ":":
				if (at(1) === ":") return take(2, "DoubleColon");
				if (at(1) === "=") return take(2, "ColonEquals");
				return take(1, "Colon");
			case "?":
				if (at(1) === ".") return take(2, "NullProperty");
				if (at(1) === "?") return take(2, "Nullish");
				return take(1, "QMark");
			case "+":
				return take(1, "Plus");
			case "-":
				if (at(1) === ">") return take(2, "Arrow");
				if (at(1) === "-") {
					this.skipLineComment();
					return null;
				}
				return take(1, "Dash");
			case "*":
				return take(1, "Asterisk");
			case "/":
				if (at(1) === ">") return take(2, "SlashGt");
				if (at(1) === "*" && this.blockCommentHasCloser()) {
					this.skipBlockComment();
					return null;
				}
				if (at(1) === "/") {
					this.skipLineComment();
					return null;
				}
				return take(1, "Slash");
			case "%":
				return take(1, "Percent");
			case "|":
				if (at(1) === "|") return take(2, "Concat");
				throw this.error(start, "unexpected '|' (expected '||')");
			case "=":
				if (at(1) === "=") return take(2, "EqSingle");
				if (at(1) === "~") return at(2) === "*" ? take(3, "IRegexDouble") : take(2, "RegexDouble");
				return take(1, "EqDouble");
			case "!":
				if (at(1) === "=") return take(2, "NotEq");
				if (at(1) === "~") return at(2) === "*" ? take(3, "NotIRegex") : take(2, "NotRegex");
				throw this.error(start, "unexpected character '!' (U+0021)");
			case "<":
				if (at(1) === "=" && at(2) === ">") return take(3, "NullSafeEq");
				if (at(1) === "=") return take(2, "LtEq");
				if (at(1) === ">") return take(2, "NotEq");
				if (at(1) === "/") return take(2, "LtSlash");
				return take(1, "Lt");
			case ">":
				return at(1) === "=" ? take(2, "GtEq") : take(1, "Gt");
			case "~":
				return at(1) === "*" ? take(2, "IRegexSingle") : take(1, "RegexSingle");
			case "'":
				return this.lexString(start);
			case "`":
			case '"':
				return this.lexQuotedIdent(start);
		}
		if (isDigit(c)) return this.lexNumber();
		if ((c === "f" || c === "F") && at(1) === "'") return this.lexTemplateString(start);
		if (isIdentStart(c)) return this.lexIdentOrKeyword(start);
		const codePoint = this.src.codePointAt(start) ?? 0;
		throw this.error(
			start,
			`unexpected character ${JSON.stringify(String.fromCodePoint(codePoint))} (U+${codePoint.toString(16).toUpperCase().padStart(4, "0")})`,
		);
	}

	private error(start: number, message: string): HogSyntaxError {
		return new HogSyntaxError(message, start, Math.max(this.pos, start + 1));
	}

	private skipTrivia(): void {
		for (;;) {
			while (this.pos < this.src.length && isWhitespace(this.src[this.pos] as string)) this.pos++;
			const c = this.src[this.pos];
			const next = this.src[this.pos + 1];
			if ((c === "-" && next === "-") || (c === "/" && next === "/")) {
				this.skipLineComment();
				continue;
			}
			if (c === "#" && !isDigit(next)) {
				this.skipLineComment();
				continue;
			}
			if (c === "/" && next === "*" && this.blockCommentHasCloser()) {
				this.skipBlockComment();
				continue;
			}
			return;
		}
	}

	/** An unterminated `/*` is not a comment: it lexes as `/` and `*`, as ANTLR's does. */
	private blockCommentHasCloser(): boolean {
		return this.src.indexOf("*/", this.pos + 2) !== -1;
	}

	private skipLineComment(): void {
		while (this.pos < this.src.length && this.src[this.pos] !== "\n") this.pos++;
	}

	private skipBlockComment(): void {
		this.pos = this.src.indexOf("*/", this.pos + 2) + 2;
	}

	private lexNumber(): TokenKind {
		const at = (ahead: number) => this.src[this.pos + ahead];
		if (at(0) === "0") {
			const prefix = at(1);
			if ((prefix === "x" || prefix === "X") && isHexDigit(at(2))) {
				this.pos += 2;
				while (isHexDigit(at(0))) this.pos++;
				// A hex float: `0x<hex>(.<hex>*)?p[+-]?<digits>`, `p` only.
				let probe = 0;
				if (at(probe) === ".") {
					probe++;
					while (isHexDigit(at(probe))) probe++;
				}
				if (at(probe) === "p" || at(probe) === "P") {
					let exponent = probe + 1;
					if (at(exponent) === "+" || at(exponent) === "-") exponent++;
					if (isDigit(at(exponent))) {
						this.pos += exponent;
						while (isDigit(at(0))) this.pos++;
					}
				}
				return "Number";
			}
			// `0b…` and `0o…` lex whole, so the parser can refuse a bad digit or the prefix.
			if (
				(prefix === "b" || prefix === "B" || prefix === "o" || prefix === "O") &&
				isDigit(at(2))
			) {
				this.pos += 2;
				while (isDigit(at(0))) this.pos++;
				return "Number";
			}
		}
		// The integer part only: `1.5` is assembled by the parser, so `t.1.2` is two tuple accesses.
		while (isDigit(at(0))) this.pos++;
		// `1.e5`: the dot belongs to the number when an exponent follows it.
		if (at(0) === "." && (at(1) === "e" || at(1) === "E")) {
			const digitAt = at(2) === "+" || at(2) === "-" ? 3 : 2;
			if (isDigit(at(digitAt))) this.pos++;
		}
		if (at(0) === "e" || at(0) === "E") {
			let probe = 1;
			if (at(probe) === "+" || at(probe) === "-") probe++;
			if (isDigit(at(probe))) {
				this.pos += probe;
				while (isDigit(at(0))) this.pos++;
			}
		}
		return "Number";
	}

	private lexIdentOrKeyword(start: number): TokenKind {
		while (isIdentPart(this.src[this.pos])) this.pos++;
		const keyword = KEYWORD_TABLE.get(this.src.slice(start, this.pos).toLowerCase());
		return keyword === undefined ? "Ident" : `kw:${keyword}`;
	}

	private lexString(start: number): TokenKind {
		this.pos++;
		for (;;) {
			const c = this.src[this.pos];
			if (c === undefined) throw new HogSyntaxError("unterminated string literal", start, this.pos);
			if (c === "'") {
				if (this.src[this.pos + 1] === "'") {
					this.pos += 2;
					continue;
				}
				this.pos++;
				return "String";
			}
			if (c === "\\") {
				const escapeAt = this.pos;
				this.pos++;
				const escaped = this.src[this.pos];
				if (escaped === undefined) continue;
				if (STRING_ESCAPES.has(escaped) || escaped === "'") {
					this.pos++;
				} else if (escaped === "x" || escaped === "X") {
					this.pos++;
					if (!isHexDigit(this.src[this.pos]) || !isHexDigit(this.src[this.pos + 1])) {
						throw new HogSyntaxError("\\x escape requires two hex digits", escapeAt, this.pos);
					}
					this.pos += 2;
				} else {
					throw new HogSyntaxError(`unrecognised escape '\\${escaped}'`, escapeAt, this.pos + 1);
				}
				continue;
			}
			this.pos++;
		}
	}

	/**
	 * `f'…'`: finds the closing quote, lexing through each `{ … }` block so
	 * strings and braces inside an expression do not end the template.
	 */
	private lexTemplateString(start: number): TokenKind {
		this.pos += 2;
		for (;;) {
			const c = this.src[this.pos];
			if (c === undefined)
				throw new HogSyntaxError("unterminated template string", start, this.pos);
			if (c === "\\") {
				this.pos += this.pos + 1 < this.src.length ? 2 : 1;
			} else if (c === "'") {
				this.pos++;
				return "TemplateString";
			} else if (c === "{") {
				this.pos++;
				let depth = 1;
				while (depth > 0) {
					const token = this.next();
					if (token.kind === "LBrace") depth++;
					else if (token.kind === "RBrace") depth--;
					else if (token.kind === "Eof") {
						throw new HogSyntaxError(
							"unterminated template-string expression block",
							start,
							this.pos,
						);
					}
				}
			} else {
				this.pos++;
			}
		}
	}

	private lexQuotedIdent(start: number): TokenKind {
		const quote = this.src[this.pos];
		this.pos++;
		for (;;) {
			const c = this.src[this.pos];
			if (c === undefined)
				throw new HogSyntaxError("unterminated quoted identifier", start, this.pos);
			if (c === quote) {
				if (this.src[this.pos + 1] === quote) {
					this.pos += 2;
					continue;
				}
				this.pos++;
				return "QuotedIdent";
			}
			if (c === "\\") {
				const escapeAt = this.pos;
				this.pos++;
				const escaped = this.src[this.pos];
				if (escaped === undefined) continue;
				if (
					STRING_ESCAPES.has(escaped) ||
					(escaped === '"' && quote === '"') ||
					(escaped === "'" && quote === "`")
				) {
					this.pos++;
				} else if (escaped === "x" || escaped === "X") {
					this.pos++;
					if (!isHexDigit(this.src[this.pos]) || !isHexDigit(this.src[this.pos + 1])) {
						throw new HogSyntaxError(
							"\\x escape in quoted identifier requires two hex digits",
							escapeAt,
							this.pos,
						);
					}
					this.pos += 2;
				} else {
					throw new HogSyntaxError(
						`unrecognised escape '\\${escaped}' in quoted identifier`,
						escapeAt,
						this.pos + 1,
					);
				}
				continue;
			}
			this.pos++;
		}
	}
}
