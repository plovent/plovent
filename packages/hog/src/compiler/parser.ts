/**
 * The Hog parser: PostHog's hand-written HogQL parser
 * (`rust/hogql/parser/src/parse{.rs,/expr.rs,/program.rs,/template.rs}`), its
 * production parser, in TypeScript. A Pratt loop for expressions and
 * recursive descent for statements, with PostHog's bounded backtracking where
 * the ANTLR grammar it matches is ambiguous.
 *
 * What Hog needs is here: programs, expressions, `f'…'` and full template
 * strings. HogQL's SQL forms are not: `SELECT` subqueries, window functions,
 * `COLUMNS(…)`, HogQLX tags and the clause-level probes that serve them are
 * refused with a syntax error.
 */

import type {
	ArithmeticOp,
	Block,
	CompareOp,
	Constant,
	Expr,
	Field,
	Node,
	Program,
	Statement,
} from "./ast.ts";
import { HogSyntaxError } from "./errors.ts";
import { isKeyword, type Keyword, Lexer, type Token, type TokenKind } from "./lexer.ts";
import { walk } from "./walk.ts";

// Binding powers, `bp.rs`: higher binds tighter.
const BP_ALIAS = 10;
const BP_TERNARY = 20;
const BP_OR = 40;
const BP_AND = 50;
const BP_NOT = 60;
const BP_BETWEEN = 65;
const BP_NULLISH = 70;
const BP_NULL_SAFE_EQ = 75;
const BP_IS_DISTINCT_FROM = 80;
const BP_IS_NULL = 85;
const BP_IGNORE_NULLS = 87;
const BP_COMPARE = 90;
const BP_ADDITIVE = 100;
const BP_MULT = 110;
const BP_UNARY_MINUS = 120;
const BP_POSTFIX = 130;

/** ClickHouse's `max_parser_depth`, shared by expression and statement nesting. */
const MAX_RECURSION_DEPTH = 1000;

type InfixOp =
	| ArithmeticOp
	| "||"
	| "=="
	| "!="
	| "<"
	| "<="
	| ">"
	| ">="
	| "=~"
	| "=~*"
	| "!~"
	| "!~*"
	| "<=>"
	| "and"
	| "or"
	| "??";

const INFIX: Partial<Record<TokenKind, [number, InfixOp]>> = {
	Asterisk: [BP_MULT, "*"],
	Slash: [BP_MULT, "/"],
	Percent: [BP_MULT, "%"],
	Plus: [BP_ADDITIVE, "+"],
	Dash: [BP_ADDITIVE, "-"],
	Concat: [BP_ADDITIVE, "||"],
	EqDouble: [BP_COMPARE, "=="],
	EqSingle: [BP_COMPARE, "=="],
	NotEq: [BP_COMPARE, "!="],
	Lt: [BP_COMPARE, "<"],
	LtEq: [BP_COMPARE, "<="],
	Gt: [BP_COMPARE, ">"],
	GtEq: [BP_COMPARE, ">="],
	RegexSingle: [BP_COMPARE, "=~"],
	RegexDouble: [BP_COMPARE, "=~"],
	IRegexSingle: [BP_COMPARE, "=~*"],
	IRegexDouble: [BP_COMPARE, "=~*"],
	NotRegex: [BP_COMPARE, "!~"],
	NotIRegex: [BP_COMPARE, "!~*"],
	NullSafeEq: [BP_NULL_SAFE_EQ, "<=>"],
	"kw:and": [BP_AND, "and"],
	"kw:or": [BP_OR, "or"],
	Nullish: [BP_NULLISH, "??"],
};

const POSTFIX = new Set<TokenKind>(["LParen", "LBracket", "Dot", "NullProperty", "DoubleColon"]);

/** Tokens that can never start an expression: they need a left operand. */
const PURE_INFIX = new Set<TokenKind>([
	"ColonEquals",
	"EqDouble",
	"EqSingle",
	"NotEq",
	"Lt",
	"LtEq",
	"Gt",
	"GtEq",
	"NullSafeEq",
	"Slash",
	"Percent",
	"RegexSingle",
	"RegexDouble",
	"IRegexSingle",
	"IRegexDouble",
	"NotRegex",
	"NotIRegex",
	"Concat",
	"Nullish",
	"Arrow",
	"DoubleColon",
	"Dot",
	"NullProperty",
]);

/** The grammar's `identifier` rule: every keyword but these. */
const NOT_IDENTIFIER = new Set<Keyword>([
	"null",
	"inf",
	"nan",
	"intersect",
	"except",
	"fn",
	"fun",
	"let",
	"while",
	"throw",
	"try",
	"catch",
	"finally",
	"materialized",
	"within",
]);

/** Keywords that are not a Field or a call's name in expression position. */
const NOT_IDENT_IN_PRIMARY = new Set<Keyword>([
	...NOT_IDENTIFIER,
	"case",
	"select",
	"cast",
	"try_cast",
	"lambda",
	"interval",
	"true",
	"false",
	"not",
]);

const INTERVAL_UNITS = new Set<Keyword>([
	"second",
	"minute",
	"hour",
	"day",
	"week",
	"month",
	"quarter",
	"year",
]);

/** Tokens that only an expression holds: one at a type group's depth makes it a parameter list. */
const TYPE_PARAM_MARKERS = new Set<TokenKind>([
	"String",
	"TemplateString",
	"Number",
	"Hash",
	"Plus",
	"Dash",
	"Slash",
	"Percent",
	"Asterisk",
	"Dot",
	"EqDouble",
	"EqSingle",
	"NotEq",
	"Lt",
	"LtEq",
	"Gt",
	"GtEq",
	"NullSafeEq",
	"Arrow",
	"ColonEquals",
	"Concat",
	"Nullish",
]);

/**
 * A NamedArgument never has a position: PostHog's parsers build it without
 * one, and wrapping it in a span leaves it bare (`named_argument`, `no_pos`).
 */
const isPositionless = (node: Node): boolean => node.node === "NamedArgument";

/**
 * Stand-ins for what Hog cannot compile but the parser reads through, each
 * with the error that refuses it if it is still in the finished tree.
 */
const UNSUPPORTED = new WeakMap<Node, HogSyntaxError>();

/** Refuses a finished tree that kept a stand-in from `UNSUPPORTED`. */
function refuseUnsupported<T extends Node>(tree: T): T {
	walk(tree, {
		enter(node) {
			const error = UNSUPPORTED.get(node);
			if (error !== undefined) throw error;
		},
	});
	return tree;
}

/** Rust's `to_ascii_lowercase`: other letters keep their case. */
const asciiLowercase = (text: string): string =>
	text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

const keywordOf = (kind: TokenKind): Keyword | null =>
	isKeyword(kind) ? (kind.slice(3) as Keyword) : null;

const validAsIdentifier = (kind: TokenKind): boolean => {
	if (kind === "Ident" || kind === "QuotedIdent") return true;
	const keyword = keywordOf(kind);
	return keyword !== null && !NOT_IDENTIFIER.has(keyword);
};

const actsAsIdentInPrimary = (keyword: Keyword) => !NOT_IDENT_IN_PRIMARY.has(keyword);

/** Could `kind` begin the body of an expression (`peek_can_start_clause_body`)? */
function canStartExpression(kind: TokenKind): boolean {
	switch (kind) {
		case "Eof":
		case "RParen":
		case "RBracket":
		case "RBrace":
		case "Comma":
		case "Semicolon":
			return false;
		default: {
			const keyword = keywordOf(kind);
			if (keyword !== null) {
				return (
					[
						"case",
						"cast",
						"try_cast",
						"lambda",
						"interval",
						"columns",
						"not",
						"true",
						"false",
						"null",
						"inf",
						"nan",
						"distinct",
						"array",
						"trim",
						"select",
						"with",
						"by",
						"recursive",
					].includes(keyword) || actsAsIdentInPrimary(keyword)
				);
			}
			return !PURE_INFIX.has(kind);
		}
	}
}

/** A base-10 integer as the grammar's DECIMAL_LITERAL (not octal, hex or a float). */
const isDecimalLiteral = (text: string) =>
	/^[0-9]+$/.test(text) && !(text.length >= 2 && /^0[0-7]+$/.test(text));

/**
 * The body between a literal's quotes: backslash escapes, and a doubled
 * quote for one (`decode_quoted_body`).
 */
function decodeQuotedBody(inner: string, quote: string): string {
	let out = "";
	for (let i = 0; i < inner.length; i++) {
		const c = inner[i] as string;
		if (c === "\\") {
			const next = inner[++i];
			switch (next) {
				case "n":
					out += "\n";
					break;
				case "t":
					out += "\t";
					break;
				case "r":
					out += "\r";
					break;
				case "0":
					break;
				case "a":
					out += "\u0007";
					break;
				case "v":
					out += "\u000b";
					break;
				case "'":
				case '"':
				case "\\":
					out += next;
					break;
				case "b":
					out += "\b";
					break;
				case "f":
					out += "\f";
					break;
				case undefined:
					out += "\\";
					break;
				default:
					out += `\\${next}`;
			}
		} else if (c === quote && inner[i + 1] === quote) {
			out += quote;
			i++;
		} else {
			out += c;
		}
	}
	return out;
}

const unquoteString = (text: string) => decodeQuotedBody(text.slice(1, -1), "'");

function identifierText(text: string, kind: TokenKind): string {
	return kind === "QuotedIdent" ? decodeQuotedBody(text.slice(1, -1), text[0] as string) : text;
}

function constant(value: Constant["value"], float = false): Constant {
	return float ? { node: "Constant", value, float: true } : { node: "Constant", value };
}

function floatConstant(value: number): Constant {
	return constant(value, true);
}

function hexFloatValue(rest: string): number {
	const p = rest.search(/[pP]/);
	const mantissa = rest.slice(0, p);
	const exponent = Number.parseInt(rest.slice(p + 1), 10) || 0;
	const [whole = "", fraction = ""] = mantissa.split(".");
	let value = 0;
	for (const digit of whole) value = value * 16 + Number.parseInt(digit, 16);
	let scale = 1 / 16;
	for (const digit of fraction) {
		value += Number.parseInt(digit, 16) * scale;
		scale /= 16;
	}
	return value * 2 ** exponent;
}

/**
 * A number literal's value (`parse_number_literal`). Integers past 2^53 lose
 * precision here; PostHog keeps them exact, but its JavaScript VM cannot.
 */
function numberLiteral(text: string, negative: boolean, at: number): Constant {
	const sign = negative ? -1 : 1;
	if (/^0[xX]/.test(text)) {
		const rest = text.slice(2);
		if (/[pP]/.test(rest)) return floatConstant(sign * hexFloatValue(rest));
		return constant(sign * Number(BigInt(`0x${rest}`)));
	}
	if (/^0[oO]/.test(text)) {
		throw new HogSyntaxError(
			`HogQL does not support \`0o\`-prefixed octal integer literals; got \`${text}\`. Use a plain decimal literal instead.`,
			at,
			at + text.length,
		);
	}
	if (/^0[bB]/.test(text)) {
		const rest = text.slice(2);
		if (!/^[01]+$/.test(rest)) {
			throw new HogSyntaxError(
				`invalid binary integer literal \`${text}\` (digits must be 0 or 1)`,
				at,
				at + text.length,
			);
		}
		const magnitude = BigInt(`0b${rest}`);
		if (magnitude >= 2n ** 64n || (negative && magnitude > 2n ** 63n)) {
			throw new HogSyntaxError(
				`HogQL binary integer literals are limited to 64 bits; got \`${text}\`.`,
				at,
				at + text.length,
			);
		}
		return constant(sign * Number(magnitude));
	}
	if (/[.eE]/.test(text)) return floatConstant(sign * Number(text));
	return constant(sign * Number(text));
}

type Alternative<T> = (parser: Parser) => T;

interface Checkpoint {
	pos: number;
	lastConsumedEnd: number;
	castAsStop: number | null;
	afterBareAlias: boolean;
}

export class Parser {
	private lexer: Lexer;
	private peek0: Token;
	private peek1: Token;
	private lastConsumedEnd: number;
	/** The `AS` that separates a CAST's value from its type. */
	private castAsStop: number | null = null;
	/** A bare alias was just built: only an outer-tier operator may wrap it. */
	private afterBareAlias = false;
	/** In a statement's right-hand side: a `(…) :=` opens the next statement. */
	private stopPostfixCallBeforeColonEquals = false;
	/** At a statement boundary: an operator whose operand fails starts the next statement. */
	private stmtRhsRecover = false;
	/** The leading primary of an INTERVAL's value. */
	private intervalValuePending = false;
	/**
	 * Parsing only to check the grammar, as ANTLR matches a cast's type
	 * parameter before taking its text: the visitor's refusals do not apply.
	 */
	private suppressUnvisited = false;
	private depth = 0;

	readonly src: string;

	constructor(src: string, start = 0) {
		this.src = src;
		this.lexer = new Lexer(src, start);
		this.peek0 = this.lexer.next();
		this.peek1 = this.lexer.next();
		this.lastConsumedEnd = start;
	}

	// ---- Cursor --------------------------------------------------------

	private peek(): TokenKind {
		return this.peek0.kind;
	}

	private peekNext(): TokenKind {
		return this.peek1.kind;
	}

	private bump(): Token {
		const consumed = this.peek0;
		this.peek0 = this.peek1;
		this.peek1 = this.lexer.next();
		this.lastConsumedEnd = consumed.end;
		return consumed;
	}

	private eat(kind: TokenKind): boolean {
		if (this.peek() !== kind) return false;
		this.bump();
		return true;
	}

	private expect(kind: TokenKind, what: string): Token {
		if (this.peek() !== kind) throw this.error(`expected ${what}, got ${this.peek()}`);
		return this.bump();
	}

	expectEof(): void {
		if (this.peek() === "Eof") return;
		const extra = isKeyword(this.peek())
			? " (reserved keyword cannot appear in this position)"
			: "";
		throw this.error(
			`trailing tokens after expression: '${this.text(this.peek0)}' (${this.peek()})${extra}`,
		);
	}

	expectTemplateClose(): void {
		if (this.peek() !== "Eof") {
			throw this.error(`expected \`}\` to close template expression, got ${this.peek()}`);
		}
	}

	private error(message: string): HogSyntaxError {
		return new HogSyntaxError(message, this.peek0.start, this.peek0.end);
	}

	private text(token: Token): string {
		return this.src.slice(token.start, token.end);
	}

	private probe(from: number): Lexer {
		return new Lexer(this.src, from);
	}

	private setLexerPos(pos: number): void {
		this.lexer = new Lexer(this.src, pos);
		this.peek0 = this.lexer.next();
		this.peek1 = this.lexer.next();
	}

	private checkpoint(): Checkpoint {
		return {
			pos: this.peek0.start,
			lastConsumedEnd: this.lastConsumedEnd,
			castAsStop: this.castAsStop,
			afterBareAlias: this.afterBareAlias,
		};
	}

	private restore(checkpoint: Checkpoint): void {
		this.setLexerPos(checkpoint.pos);
		this.lastConsumedEnd = checkpoint.lastConsumedEnd;
		this.castAsStop = checkpoint.castAsStop;
		this.afterBareAlias = checkpoint.afterBareAlias;
	}

	/** The first alternative that parses, as ANTLR's adaptive prediction picks. */
	private tryAlt<T>(alternatives: Alternative<T>[]): T {
		const checkpoint = this.checkpoint();
		let last: HogSyntaxError | undefined;
		for (const alternative of alternatives) {
			try {
				return alternative(this);
			} catch (error) {
				if (!(error instanceof HogSyntaxError) || error.fatal) throw error;
				this.restore(checkpoint);
				last = error;
			}
		}
		throw last ?? this.error("no matching alternative");
	}

	/** Runs `parse`, rolling back and returning null where it fails. */
	private attempt<T>(parse: () => T): T | null {
		const checkpoint = this.checkpoint();
		try {
			return parse();
		} catch (error) {
			if (!(error instanceof HogSyntaxError) || error.fatal) throw error;
			this.restore(checkpoint);
			return null;
		}
	}

	private wrap<T extends Node>(node: T, start: number, end = this.lastConsumedEnd): T {
		if (node.start === undefined && !isPositionless(node)) {
			node.start = start;
			node.end = end;
		}
		return node;
	}

	private nested<T>(parse: () => T): T {
		if (++this.depth > MAX_RECURSION_DEPTH) {
			this.depth--;
			throw this.error("input too deeply nested");
		}
		try {
			return parse();
		} finally {
			this.depth--;
		}
	}

	// ---- Probes --------------------------------------------------------

	/** Skips a balanced bracket group whose opener was just consumed by `probe`. */
	private static skipBalanced(probe: Lexer): boolean {
		let depth = 1;
		for (;;) {
			const token = probe.next();
			if (token.kind === "LParen" || token.kind === "LBracket" || token.kind === "LBrace") {
				depth++;
			} else if (token.kind === "RParen" || token.kind === "RBracket" || token.kind === "RBrace") {
				if (--depth === 0) return true;
			} else if (token.kind === "Eof") {
				return false;
			}
		}
	}

	private safeProbe<T>(probe: () => T, otherwise: T): T {
		try {
			return probe();
		} catch (error) {
			if (error instanceof HogSyntaxError) return otherwise;
			throw error;
		}
	}

	/** The token after the one at peek1. */
	private kindAfterNext(): TokenKind | null {
		return this.safeProbe(() => this.probe(this.peek1.end).next().kind, null);
	}

	/** Is the `(` at peek1 followed, after its `)`, by `->`? */
	private parensFollowedByArrow(): boolean {
		return this.safeProbe(() => {
			const probe = this.probe(this.peek1.end);
			return Parser.skipBalanced(probe) && probe.next().kind === "Arrow";
		}, false);
	}

	/** Is the `(` at peek0 followed, after its `)`, by another `(`? */
	private parenFollowedByLParen(): boolean {
		return this.safeProbe(() => {
			const probe = this.probe(this.peek0.end);
			return Parser.skipBalanced(probe) && probe.next().kind === "LParen";
		}, false);
	}

	private peekLParenIsEmpty(): boolean {
		return this.kindAfterNext() === "RParen";
	}

	private dotNextIsChainLink(): boolean {
		if (this.peekNext() !== "Dot") return false;
		const after = this.kindAfterNext();
		return after !== null && (after === "Ident" || after === "QuotedIdent" || isKeyword(after));
	}

	/** Does the `(…)` group whose interior starts at `contentStart`, with any access suffixes, lead into `:=`? */
	private parenBlockThenColonEquals(contentStart: number): boolean {
		return this.safeProbe(() => {
			const probe = this.probe(contentStart);
			if (!Parser.skipBalanced(probe)) return false;
			for (;;) {
				const token = probe.next();
				if (token.kind === "ColonEquals") return true;
				if (token.kind === "Dot") {
					const part = probe.next().kind;
					if (
						!(part === "Ident" || part === "QuotedIdent" || part === "Number" || isKeyword(part))
					) {
						return false;
					}
				} else if (token.kind === "LBracket") {
					if (!Parser.skipBalanced(probe)) return false;
				} else {
					return false;
				}
			}
		}, false);
	}

	/** Do the parens at peek1 open with `SELECT`/`WITH`? Subqueries are not Hog. */
	private parensOpenSelect(): boolean {
		const after = this.kindAfterNext();
		return after === "kw:select" || after === "kw:with";
	}

	// ---- Entry points ------------------------------------------------

	parseExpression(): Expr {
		const lambda = this.tryBareListLambda();
		if (lambda !== null) return this.pratt(lambda, 0, lambda.start ?? 0);
		return this.parseExpr(0);
	}

	parseProgram(): Program {
		const start = this.peek0.start;
		const declarations: Statement[] = [];
		while (this.peek() !== "Eof") {
			if (this.eat("Semicolon")) continue;
			declarations.push(this.parseDeclaration());
		}
		return this.wrap({ node: "Program", declarations }, start, this.src.length);
	}

	// ---- Expressions ---------------------------------------------------

	parseExpr(minBp: number): Expr {
		return this.nested(() => {
			const start = this.peek0.start;
			const lhs = this.wrap(this.parsePrefix(), start);
			return this.pratt(lhs, minBp, start);
		});
	}

	private pratt(initial: Expr, minBp: number, start: number): Expr {
		let lhs = initial;
		for (;;) {
			const kind = this.peek();
			const afterAlias = this.afterBareAlias;
			this.afterBareAlias = false;
			if (afterAlias && !["kw:and", "kw:or", "kw:as", "QMark"].includes(kind)) break;

			const infix = INFIX[kind];
			if (infix !== undefined) {
				const [lbp, op] = infix;
				if (lbp < minBp) break;
				// `%` with nothing after it is LIMIT's PERCENT marker, not modulo.
				if (kind === "Percent") {
					const next = this.peekNext();
					if (!canStartExpression(next) || PURE_INFIX.has(next)) break;
				}
				if (this.stmtRhsRecover) {
					const checkpoint = this.checkpoint();
					this.bump();
					const rhs = this.attemptExpr(lbp + 1);
					if (rhs === null) {
						this.restore(checkpoint);
						break;
					}
					lhs = this.wrap(buildInfix(op, lhs, rhs), start);
					continue;
				}
				this.bump();
				const rhs = this.parseExpr(lbp + 1);
				lhs = this.wrap(buildInfix(op, lhs, rhs), start);
				continue;
			}

			if (this.stmtRhsRecover) {
				const checkpoint = this.checkpoint();
				let extended: Expr | null = null;
				try {
					extended = this.trySpecialInfix(kind, lhs, minBp, start);
				} catch (error) {
					if (!(error instanceof HogSyntaxError) || error.fatal) throw error;
					this.restore(checkpoint);
					break;
				}
				if (extended !== null) {
					lhs = this.wrap(extended, start);
					continue;
				}
			} else {
				const extended = this.trySpecialInfix(kind, lhs, minBp, start);
				if (extended !== null) {
					lhs = this.wrap(extended, start);
					continue;
				}
			}

			if (POSTFIX.has(kind)) {
				if (BP_POSTFIX < minBp) break;
				// `(a) := (b) (c) := (d)`: the `(c)` opens the next statement.
				if (
					kind === "LParen" &&
					this.stopPostfixCallBeforeColonEquals &&
					this.parenBlockThenColonEquals(this.peek0.end)
				) {
					break;
				}
				if (this.stmtRhsRecover) {
					const current = lhs;
					const extended = this.attempt(() => this.parsePostfix(kind, current));
					if (extended === null) break;
					lhs = this.wrap(extended, start);
					continue;
				}
				lhs = this.wrap(this.parsePostfix(kind, lhs), start);
				continue;
			}
			break;
		}
		return this.wrap(lhs, start);
	}

	private attemptExpr(minBp: number): Expr | null {
		try {
			return this.parseExpr(minBp);
		} catch (error) {
			if (!(error instanceof HogSyntaxError) || error.fatal) throw error;
			return null;
		}
	}

	private parsePrefix(): Expr {
		const kind = this.peek();
		if (kind === "Ident" || kind === "QuotedIdent" || isKeyword(kind)) {
			const lambda = this.tryBareListLambda();
			if (lambda !== null) return lambda;
		}
		if (kind === "Dash" || kind === "Plus") return this.parseSigned(kind === "Dash");
		if (kind === "kw:not") return this.parseNot();
		if (
			kind === "Lt" &&
			/^<[a-zA-Z_]/.test(this.src.slice(this.peek0.start, this.peek0.start + 2))
		) {
			throw this.error("HogQLX tags are not supported");
		}
		return this.parsePrimary();
	}

	/** `-<number>` and `+<number>` are signed literals; any other `-` negates. */
	private parseSigned(negative: boolean): Expr {
		const next = this.peekNext();
		if (next === "Number") {
			this.bump();
			const number = this.bump();
			return numberLiteral(this.fractional(this.text(number)), negative, number.start);
		}
		if (next === "Dot") {
			const float = this.signedDotFloat(negative);
			if (float !== null) return float;
		}
		if (next === "kw:inf") {
			this.bump();
			this.bump();
			return floatConstant(negative ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY);
		}
		if (next === "kw:nan") {
			this.bump();
			this.bump();
			return floatConstant(Number.NaN);
		}
		if (!negative) throw this.error("unary `+` only applies to a number literal");
		this.bump();
		const rhs = this.parseExpr(BP_UNARY_MINUS);
		return { node: "ArithmeticOperation", left: constant(0), right: rhs, op: "-" };
	}

	private signedDotFloat(negative: boolean): Expr | null {
		const after = this.kindAfterNext();
		if (after !== "Number") return null;
		this.bump();
		this.bump();
		const digits = this.bump();
		return numberLiteral(`.${this.text(digits)}`, negative, digits.start);
	}

	/**
	 * `NOT …`: the unary operator, the function `not(…)`, or a Field named
	 * `not`, decided as PostHog's parser decides it (`parse_prefix`).
	 */
	private parseNot(): Expr {
		const next = this.peekNext();
		if (next === "LParen" && (this.parensOpenSelect() || this.parensFollowedByArrow())) {
			this.bump();
			return { node: "Not", expr: this.parseExpr(BP_NOT) };
		}
		if (next === "LParen") return this.parseIdentLead();
		if (next === "Arrow") return this.parseSingleArgArrowLambda();
		if (
			[
				"Comma",
				"RParen",
				"RBracket",
				"RBrace",
				"Eof",
				"NullProperty",
				"Dot",
				"DoubleColon",
				"Nullish",
				"Concat",
				"EqDouble",
				"EqSingle",
				"NotEq",
				"Lt",
				"LtEq",
				"Gt",
				"GtEq",
				"NullSafeEq",
				"RegexSingle",
				"RegexDouble",
				"IRegexSingle",
				"IRegexDouble",
				"NotRegex",
				"NotIRegex",
				"Slash",
				"Percent",
				"ColonEquals",
			].includes(next)
		) {
			return this.parseIdentLead();
		}
		const unaryOrField = (): Expr => {
			const checkpoint = this.checkpoint();
			this.bump();
			const rhs = this.attemptExpr(BP_NOT);
			if (rhs !== null) return { node: "Not", expr: rhs };
			this.restore(checkpoint);
			return this.parseIdentLead();
		};
		// At a statement boundary the shortest leading statement wins.
		if (this.stmtRhsRecover) return unaryOrField();
		const after = this.kindAfterNext();
		const ends = (kind: TokenKind | null) =>
			kind === null || ["Eof", "Comma", "RParen", "RBracket", "RBrace", "Semicolon"].includes(kind);
		if (
			next === "kw:as" &&
			(after === "Ident" ||
				after === "QuotedIdent" ||
				after === "kw:date" ||
				after === "kw:first" ||
				after === "kw:id" ||
				after === "kw:key")
		) {
			return this.parseIdentLead();
		}
		if (next === "kw:in" && !ends(after) && after !== "LParen") return this.parseIdentLead();
		if (
			(next === "kw:like" || next === "kw:ilike" || next === "kw:between") &&
			!ends(after) &&
			after !== "LParen"
		) {
			return this.parseIdentLead();
		}
		if (
			next === "kw:is" &&
			(after === "kw:null" || after === "kw:not" || after === "kw:distinct")
		) {
			return this.parseIdentLead();
		}
		if (next === "Asterisk" && !this.asteriskAfterNotStartsExpression(after)) {
			return this.parseIdentLead();
		}
		if ((next === "kw:and" || next === "kw:or") && after !== null && canStartExpression(after)) {
			return this.parseIdentLead();
		}
		if (next === "kw:ignore" && after === "kw:nulls") return this.parseIdentLead();
		return unaryOrField();
	}

	/** After `NOT *`: is `*` a whole operand (a Field) rather than multiplication? */
	private asteriskAfterNotStartsExpression(after: TokenKind | null): boolean {
		if (after === null) return true;
		if (["Eof", "RParen", "RBracket", "RBrace", "Comma", "Semicolon"].includes(after)) return true;
		if (POSTFIX.has(after) || INFIX[after] !== undefined || after === "Asterisk") return true;
		return [
			"QMark",
			"Colon",
			"kw:is",
			"kw:in",
			"kw:like",
			"kw:ilike",
			"kw:between",
			"kw:not",
			"kw:as",
			"kw:exclude",
			"kw:columns",
			"kw:ignore",
		].includes(after);
	}

	private parsePrimary(): Expr {
		const token = this.peek0;
		const intervalValue = this.intervalValuePending;
		this.intervalValuePending = false;
		const kind = token.kind;
		switch (kind) {
			case "Number": {
				this.bump();
				return numberLiteral(this.fractional(this.text(token)), false, token.start);
			}
			case "Dot":
				if (this.peekNext() === "Number") {
					this.bump();
					const digits = this.bump();
					return numberLiteral(`.${this.text(digits)}`, false, digits.start);
				}
				break;
			case "String":
				this.bump();
				return constant(unquoteString(this.text(token)));
			case "TemplateString": {
				const raw = this.text(token);
				if (raw.startsWith("F'")) throw this.error("mismatched input 'F''");
				this.bump();
				return parseTemplateBody(this.src, token.start + 2, token.end - 1);
			}
			case "kw:true":
			case "kw:false":
				if (this.peekNext() === "LParen" || this.dotNextIsChainLink()) return this.parseIdentLead();
				this.bump();
				return constant(kind === "kw:true");
			case "kw:null":
				this.bump();
				return constant(null);
			case "kw:inf":
				this.bump();
				return floatConstant(Number.POSITIVE_INFINITY);
			case "kw:nan":
				this.bump();
				return floatConstant(Number.NaN);
			case "kw:case": {
				const next = this.peekNext();
				const caseBody =
					(next === "kw:when" || (canStartExpression(next) && !PURE_INFIX.has(next))) &&
					!(next === "LParen" && this.peekLParenIsEmpty() && !this.parensFollowedByArrow()) &&
					!(
						next === "LParen" &&
						(this.kindAfterNext() === "kw:order" || this.kindAfterNext() === "kw:distinct")
					);
				if (caseBody) {
					return this.tryAlt<Expr>([(p) => p.parseCaseExpr(), (p) => p.parseIdentLead()]);
				}
				return this.parseIdentLead();
			}
			case "kw:cast":
			case "kw:try_cast":
				if (this.peekNext() === "LParen" && !this.peekLParenIsEmpty()) {
					return this.tryAlt<Expr>([
						(p) => p.parseCastExpr(kind === "kw:try_cast"),
						(p) => p.parseIdentLead(),
					]);
				}
				return this.parseIdentLead();
			case "kw:interval":
				return this.parseIntervalOrIdent(intervalValue);
			case "kw:date":
			case "kw:timestamp":
				if (this.peekNext() === "String") {
					if (this.suppressUnvisited) {
						this.bump();
						return constant(unquoteString(this.text(this.bump())));
					}
					const error = new HogSyntaxError(
						"Date and timestamp literals are not supported",
						token.start,
						token.end,
					);
					error.fatal = true;
					throw error;
				}
				return this.parseIdentLead();
			case "kw:lambda":
				return this.tryAlt<Expr>([(p) => p.parseLambdaKeyword(), (p) => p.parseIdentLead()]);
			case "kw:select":
				if (canStartExpression(this.peekNext()) && this.peekNext() !== "LParen") {
					throw this.error("SELECT queries are not supported in Hog");
				}
				return this.parseIdentLead();
			case "kw:columns":
				// What HogQL reads as a COLUMNS expression, which Hog cannot compile;
				// what it reads as a call to `columns` stays one.
				if (this.peekNext() === "LParen" && !this.peekLParenIsEmpty() && this.isColumnsExpr()) {
					return this.parseUnsupportedColumns();
				}
				return this.parseIdentLead();
			case "kw:trim":
				if (this.peekNext() === "LParen" && this.isTrimKeywordForm()) {
					return this.tryAlt<Expr>([(p) => p.parseTrimKeywordForm(), (p) => p.parseIdentLead()]);
				}
				return this.parseIdentLead();
			case "Hash":
				return this.parsePositional();
			case "LParen":
				return this.parseParenOrLambda();
			case "LBracket":
				return this.parseArrayLiteral();
			case "LBrace":
				return this.parseBraceDictOrPlaceholder();
			case "kw:array":
				if (this.peekNext() === "LBracket") {
					this.bump();
					return this.parseArrayLiteral();
				}
				return this.parseIdentLead();
			case "Asterisk":
				this.bump();
				return { node: "Field", chain: ["*"] };
			case "Ident":
				if (this.peekNext() === "Arrow") return this.parseSingleArgArrowLambda();
				return this.parseIdentLead();
			case "QuotedIdent":
				return this.parseIdentLead();
			case "RBrace":
				throw this.error("Unmatched curly bracket");
			default:
				// A keyword read as a name, or nothing an expression starts with: below, with `.` not before a number.
				break;
		}
		const keyword = keywordOf(kind);
		if (keyword !== null && actsAsIdentInPrimary(keyword)) return this.parseIdentLead();
		throw this.error(`unexpected token in expression: ${kind}`);
	}

	/**
	 * `<n>.<digits>` and `<n>.` are floats, assembled here so that `t.1.2`
	 * stays two tuple accesses (`consume_optional_fractional`).
	 */
	private fractional(leading: string): string {
		if (this.peek() !== "Dot") return leading;
		if (/^0[xXbB]/.test(leading)) return leading;
		// `017.5` is the octal literal 017 then a tuple access, as ANTLR lexes it.
		if (leading.length > 1 && /^0[0-7]+$/.test(leading)) return leading;
		const next = this.peekNext();
		let asFloat: boolean;
		if (next === "Number" || next === "Ident" || next === "QuotedIdent") {
			asFloat = false;
		} else if (next === "kw:ignore") {
			asFloat = this.kindAfterNext() === "kw:nulls";
		} else if (isKeyword(next)) {
			asFloat = [
				"kw:and",
				"kw:or",
				"kw:is",
				"kw:like",
				"kw:ilike",
				"kw:in",
				"kw:between",
				"kw:not",
			].includes(next);
		} else {
			asFloat = true;
		}
		if (asFloat) {
			this.bump();
			return `${leading}.0`;
		}
		if (next !== "Number") return leading;
		this.bump();
		const fraction = this.bump();
		return `${leading}.${this.text(fraction)}`;
	}

	private parseCaseExpr(): Expr {
		this.expect("kw:case", "CASE");
		let scrutinee: Expr | null = null;
		if (this.peek() !== "kw:when") {
			scrutinee = this.parseExpr(0);
		} else {
			const checkpoint = this.checkpoint();
			const speculative = this.attemptExpr(0);
			if (
				speculative !== null &&
				this.peek() === "kw:when" &&
				!(speculative.node === "Field" && speculative.chain.length === 1)
			) {
				scrutinee = speculative;
			} else {
				this.restore(checkpoint);
			}
		}
		const branches: Expr[] = [];
		while (this.eat("kw:when")) {
			branches.push(this.parseExpr(0));
			this.expect("kw:then", "THEN");
			branches.push(this.parseExpr(0));
		}
		if (branches.length === 0) throw this.error("CASE expression requires at least one WHEN");
		const otherwise = this.eat("kw:else") ? this.parseExpr(0) : constant(null);
		this.expect("kw:end", "END");
		if (scrutinee !== null) {
			return {
				node: "Call",
				name: "_caseWithExpression",
				args: [scrutinee, ...branches, otherwise],
			};
		}
		const args = [...branches, otherwise];
		return { node: "Call", name: args.length === 3 ? "if" : "multiIf", args };
	}

	/** `CAST(expr AS type)`. */
	private parseCastExpr(isTry: boolean): Expr {
		this.bump();
		this.expect("LParen", "(");
		const separator = this.castSeparator();
		const previous = this.castAsStop;
		this.castAsStop = separator;
		let expr: Expr;
		try {
			expr = this.parseExpr(0);
		} finally {
			this.castAsStop = previous;
		}
		this.expect("kw:as", "AS");
		const typeName = this.parseTypeExpr();
		this.expect("RParen", ")");
		return { node: isTry ? "TryCast" : "TypeCast", expr, type_name: typeName };
	}

	/**
	 * A cast's type, named as PostHog's visitor names it (`parse_type_expr`):
	 * identifiers lowercased and unquoted, a compound name's words joined by
	 * spaces, nested and parametric types rebuilt from their parts, `[]` and
	 * `[N]` kept. An `Enum('a' = 1)` list is refused, as PostHog refuses it.
	 */
	private parseTypeExpr(): string {
		let name = this.parseTypeAtom();
		while (this.peek() === "LBracket") {
			this.bump();
			let suffix = "[";
			if (this.peek() === "Number") suffix += this.text(this.bump());
			this.expect("RBracket", "]");
			name += `${suffix}]`;
		}
		return name;
	}

	private typeTokenText(token: Token): string {
		return asciiLowercase(
			token.kind === "QuotedIdent"
				? identifierText(this.text(token), token.kind)
				: this.text(token),
		);
	}

	private parseTypeAtom(): string {
		const head = this.bump();
		if (!validAsIdentifier(head.kind)) {
			throw new HogSyntaxError(`expected type identifier, got ${head.kind}`, head.start, head.end);
		}
		let name = this.typeTokenText(head);
		if (this.peek() === "LParen") {
			this.bump();
			// A whole `'name' = number` list is an Enum, which PostHog does not support.
			if (this.parenBodyIsEnumValueList()) {
				if (this.suppressUnvisited) {
					while (this.peek() !== "RParen") this.bump();
					this.expect("RParen", ")");
					return `${name}(<discarded-enum>)`;
				}
				const error = new HogSyntaxError(
					"Unsupported rule: ColumnTypeExprEnum",
					this.peek0.start,
					this.peek0.end,
				);
				error.fatal = true;
				throw error;
			}
			// One expression-only token at the group's depth makes every item an
			// expression, kept as its text run together, as ANTLR's `getText()`.
			const raw = this.groupIsParamMode();
			const parts: string[] = [];
			if (this.peek() !== "RParen") {
				for (;;) {
					parts.push(raw ? this.consumeRawTypeParamText() : this.parseTypeParamItem());
					if (!this.eat("Comma")) break;
					if (this.peek() === "RParen") break;
				}
			}
			this.expect("RParen", ")");
			return `${name}(${parts.join(", ")})`;
		}
		// A compound name: `TIME WITH TIME ZONE`.
		while (validAsIdentifier(this.peek()) && this.peek() !== "kw:as")
			name += ` ${this.typeTokenText(this.bump())}`;
		return name;
	}

	/** Is the parenthesised body at peek0 a complete `'name' = number, …` list? */
	private parenBodyIsEnumValueList(): boolean {
		return this.safeProbe(() => {
			let pos = this.peek0.start;
			for (;;) {
				const probe = this.probe(pos);
				const key = probe.next().kind;
				if (key !== "String" && key !== "TemplateString") return false;
				if (probe.next().kind !== "EqDouble") return false;
				let value = probe.next().kind;
				if (value === "Plus" || value === "Dash") value = probe.next().kind;
				if (value !== "Number" && value !== "Dot" && value !== "kw:inf" && value !== "kw:nan")
					return false;
				// A float is assembled across `Number`, `.` and `Number` tokens.
				let separator = probe.next();
				while (separator.kind === "Dot" || separator.kind === "Number") separator = probe.next();
				if (separator.kind === "RParen") return true;
				if (separator.kind !== "Comma") return false;
				pos = separator.end;
				if (this.probe(pos).next().kind === "RParen") return true;
			}
		}, false);
	}

	/** Does an expression-only token sit at the depth of the type group being parsed? */
	private groupIsParamMode(): boolean {
		return this.safeProbe(() => {
			const probe = this.probe(this.peek0.start);
			let depth = 0;
			for (let i = 0; i < 4096; i++) {
				const kind = probe.next().kind;
				if (kind === "Eof") return false;
				if (kind === "RParen" && depth === 0) return false;
				if (kind === "LBrace" && depth === 0) return true;
				if (kind === "LParen" || kind === "LBracket" || kind === "LBrace") depth++;
				else if (kind === "RParen" || kind === "RBracket" || kind === "RBrace") depth--;
				else if (depth === 0 && TYPE_PARAM_MARKERS.has(kind)) return true;
			}
			return false;
		}, false);
	}

	/** One item of a type's parameters: a `field type` pair, a type, or an expression's text. */
	private parseTypeParamItem(): string {
		if (validAsIdentifier(this.peek()) && validAsIdentifier(this.peekNext())) {
			const checkpoint = this.checkpoint();
			const field = this.typeTokenText(this.bump());
			try {
				const type = this.parseTypeExpr();
				if (this.peek() === "Comma" || this.peek() === "RParen") return `${field} ${type}`;
			} catch (error) {
				if (!(error instanceof HogSyntaxError)) throw error;
			}
			this.restore(checkpoint);
		}
		const checkpoint = this.checkpoint();
		try {
			const type = this.parseTypeExpr();
			if (this.peek() === "Comma" || this.peek() === "RParen") return type;
		} catch (error) {
			if (!(error instanceof HogSyntaxError) || error.fatal) throw error;
		}
		this.restore(checkpoint);
		return this.consumeRawTypeParamText();
	}

	/**
	 * A type parameter that is an expression: checked as one, then kept as its
	 * tokens' text run together, case and quotes as written, trailing commas
	 * dropped (ANTLR's `getText()`).
	 */
	private consumeRawTypeParamText(): string {
		const checkpoint = this.checkpoint();
		const previous = this.suppressUnvisited;
		this.suppressUnvisited = true;
		try {
			this.parseExpr(0);
		} finally {
			this.suppressUnvisited = previous;
		}
		if (this.peek() !== "Comma" && this.peek() !== "RParen")
			throw this.error("type parameter is not a valid expression");
		this.restore(checkpoint);
		let out = "";
		let depth = 0;
		for (;;) {
			const kind = this.peek();
			if (kind === "Eof" || ((kind === "Comma" || kind === "RParen") && depth === 0)) break;
			if (kind === "LParen" || kind === "LBracket" || kind === "LBrace") {
				depth++;
				out += this.text(this.bump());
			} else if (kind === "RParen" || kind === "RBracket" || kind === "RBrace") {
				depth--;
				out += this.text(this.bump());
			} else if (kind === "Comma") {
				this.bump();
				const next = this.peek();
				if (next !== "RParen" && next !== "RBracket" && next !== "RBrace") out += ",";
			} else {
				const keyword = keywordOf(kind);
				if (keyword !== null && NOT_IDENTIFIER.has(keyword)) {
					throw this.error(`unexpected \`${keyword}\` keyword in type expression`);
				}
				out += this.text(this.bump());
			}
		}
		return out;
	}

	/** The last `AS` at the CAST's own depth: earlier ones alias its value. */
	private castSeparator(): number | null {
		return this.safeProbe(() => {
			const probe = this.probe(this.peek0.start);
			let depth = 0;
			let last: number | null = null;
			for (;;) {
				const token = probe.next();
				if (token.kind === "LParen" || token.kind === "LBracket" || token.kind === "LBrace") {
					depth++;
				} else if (
					token.kind === "RParen" ||
					token.kind === "RBracket" ||
					token.kind === "RBrace"
				) {
					if (depth === 0) return last;
					depth--;
				} else if (token.kind === "kw:as" && depth === 0) {
					last = token.start;
				} else if (token.kind === "Eof") {
					return last;
				}
			}
		}, null);
	}

	private parseIntervalOrIdent(intervalValue: boolean): Expr {
		const next = this.peekNext();
		if (intervalValue) {
			// A nested INTERVAL in an INTERVAL's value. Its string form carries
			// its own unit and leaves the one after it to the outer interval;
			// with two units after the string, the first is its own.
			if (next === "String") {
				return fatally(() =>
					this.intervalStringTrailingUnitCount() >= 2
						? this.parseIntervalExpr()
						: this.parseIntervalStringOnly(),
				);
			}
			// Otherwise it is an interval only where that leaves a unit for the
			// outer one, after any postfix operators on it.
			const checkpoint = this.checkpoint();
			try {
				const inner = this.parseIntervalExpr();
				if (this.intervalUnitFollowsPostfixRun()) return inner;
			} catch (error) {
				if (!(error instanceof HogSyntaxError) || error.fatal) throw error;
			}
			this.restore(checkpoint);
			return this.parseIdentLead();
		}
		if (next === "String" || (canStartExpression(next) && !PURE_INFIX.has(next))) {
			if (next === "String") return fatally(() => this.parseIntervalExpr());
			return this.tryAlt<Expr>([(p) => p.parseIntervalExpr(), (p) => p.parseIdentLead()]);
		}
		return this.parseIdentLead();
	}

	/**
	 * Would `columns(…)` at peek0 parse as a COLUMNS expression
	 * (`parse_columns_expr`): a regex string, a `*` with EXCLUDE or REPLACE,
	 * a qualified `t.*`, or a list of expressions?
	 */
	private isColumnsExpr(): boolean {
		const checkpoint = this.checkpoint();
		try {
			this.expect("kw:columns", "COLUMNS");
			this.expect("LParen", "(");
			if (this.peek() === "String" && this.peekNext() === "RParen") return true;
			if (
				this.peek() === "Asterisk" &&
				(this.peekNext() === "kw:exclude" || this.peekNext() === "kw:replace")
			)
				return true;
			if (validAsIdentifier(this.peek()) && this.peekNext() === "Dot") {
				const qualified = this.safeProbe(() => {
					const probe = this.probe(this.peek0.start);
					probe.next();
					for (;;) {
						if (probe.next().kind !== "Dot") return false;
						const link = probe.next().kind;
						if (link === "Asterisk") return true;
						if (!validAsIdentifier(link)) return false;
					}
				}, false);
				if (qualified) return true;
			}
			for (;;) {
				this.parseExpr(0);
				if (!this.eat("Comma") || this.peek() === "RParen") break;
			}
			this.expect("RParen", ")");
			return true;
		} catch (error) {
			if (!(error instanceof HogSyntaxError) || error.fatal) throw error;
			return false;
		} finally {
			this.restore(checkpoint);
		}
	}

	/**
	 * A COLUMNS expression, read to its closing parenthesis as PostHog reads
	 * it (`parse_columns_expr`), so that a statement giving it up decides as
	 * PostHog's parser does: `return columns('a') := 1` returns `columns`.
	 * Hog cannot compile one, so a tree that keeps it is refused.
	 */
	private parseUnsupportedColumns(): Expr {
		const keyword = this.bump();
		this.expect("LParen", "(");
		for (let depth = 1; depth > 0;) {
			const kind = this.peek();
			if (kind === "Eof") throw this.error("expected ), got Eof");
			if (kind === "LParen" || kind === "LBracket" || kind === "LBrace") depth++;
			else if (kind === "RParen" || kind === "RBracket" || kind === "RBrace") depth--;
			this.bump();
		}
		const node: Expr = { node: "Tuple", exprs: [] };
		const error = new HogSyntaxError(
			"COLUMNS(…) is not supported in Hog",
			keyword.start,
			keyword.end,
		);
		error.fatal = true;
		UNSUPPORTED.set(node, error);
		return node;
	}

	/** `INTERVAL '<count> <unit>'`, leaving any unit after it (`parse_interval_string_only`). */
	private parseIntervalStringOnly(): Expr {
		this.expect("kw:interval", "INTERVAL");
		const stringToken = this.peek0;
		const raw = unquoteString(this.text(stringToken));
		this.bump();
		if (this.suppressUnvisited)
			return { node: "Call", name: "toIntervalSecond", args: [constant(raw)] };
		const space = raw.indexOf(" ");
		if (space === -1) {
			const error = new HogSyntaxError(
				"Unsupported interval type: must be in the format '<count> <unit>'",
				stringToken.start,
				stringToken.end,
			);
			error.fatal = true;
			throw error;
		}
		return intervalFromString(raw.slice(0, space), raw.slice(space + 1), stringToken);
	}

	/** The unit keywords right after the string at peek1, up to two. */
	private intervalStringTrailingUnitCount(): number {
		return this.safeProbe(() => {
			const probe = this.probe(this.peek1.end);
			let count = 0;
			while (count < 2 && INTERVAL_UNITS.has(keywordOf(probe.next().kind) as Keyword)) count++;
			return count;
		}, 0);
	}

	/** Does a unit keyword follow, past calls, subscripts and members on what was just parsed? */
	private intervalUnitFollowsPostfixRun(): boolean {
		return this.safeProbe(() => {
			const probe = this.probe(this.peek0.start);
			for (;;) {
				const kind = probe.next().kind;
				if (INTERVAL_UNITS.has(keywordOf(kind) as Keyword)) return true;
				if (kind === "LParen" || kind === "LBracket") {
					if (!Parser.skipBalanced(probe)) return false;
				} else if (kind === "Dot" || kind === "NullProperty") {
					probe.next();
				} else {
					return false;
				}
			}
		}, false);
	}

	/** Is peek0 a `WITH` that begins `WITH [LOCAL] TIME ZONE`? */
	private peekIsWithTimeZone(): boolean {
		if (this.peek() !== "kw:with") return false;
		return this.safeProbe(() => {
			let time = this.peek1;
			if (time.kind === "kw:local") time = this.probe(this.peek1.end).next();
			if (time.kind !== "kw:time") return false;
			return this.probe(time.end).next().kind === "kw:zone";
		}, false);
	}

	private parseIntervalExpr(): Expr {
		this.expect("kw:interval", "INTERVAL");
		const nextIsUnit = intervalCallName(this.text(this.peek1)) !== null;
		if (this.peek() === "String" && !nextIsUnit) {
			const stringToken = this.peek0;
			const raw = unquoteString(this.text(stringToken));
			if (this.suppressUnvisited) {
				this.bump();
				return { node: "Call", name: "toIntervalSecond", args: [constant(raw)] };
			}
			const space = raw.indexOf(" ");
			if (space !== -1) {
				this.bump();
				return intervalFromString(raw.slice(0, space), raw.slice(space + 1), stringToken);
			}
			const checkpoint = this.checkpoint();
			const valueUnit = this.attempt(() => this.parseIntervalValueUnit());
			if (valueUnit !== null) return valueUnit;
			this.restore(checkpoint);
			const error = new HogSyntaxError(
				"Unsupported interval type: must be in the format '<count> <unit>'",
				stringToken.start,
				stringToken.end,
			);
			error.fatal = true;
			throw error;
		}
		return this.parseIntervalValueUnit();
	}

	private parseIntervalValueUnit(): Expr {
		this.intervalValuePending = true;
		let value: Expr;
		try {
			value = this.parseExpr(0);
		} finally {
			this.intervalValuePending = false;
		}
		const unit = this.bump();
		const keyword = keywordOf(unit.kind);
		if (keyword === null || !INTERVAL_UNITS.has(keyword)) {
			throw new HogSyntaxError(
				`expected interval unit keyword, got ${unit.kind}`,
				unit.start,
				unit.end,
			);
		}
		return { node: "Call", name: intervalCallName(this.text(unit)) as string, args: [value] };
	}

	private isTrimKeywordForm(): boolean {
		const after = this.kindAfterNext();
		return after === "kw:leading" || after === "kw:trailing" || after === "kw:both";
	}

	private parseTrimKeywordForm(): Expr {
		this.expect("kw:trim", "TRIM");
		this.expect("LParen", "(");
		const direction = this.bump().kind;
		const name =
			direction === "kw:leading" ? "trimLeft" : direction === "kw:trailing" ? "trimRight" : "trim";
		if (this.peek() !== "String" && this.peek() !== "TemplateString") {
			throw this.error("TRIM substring must be a string literal or template string");
		}
		const characters = this.parseExpr(0);
		this.expect("kw:from", "FROM");
		const expr = this.parseExpr(0);
		this.expect("RParen", ")");
		return { node: "Call", name, args: [expr, characters] };
	}

	private parseLambdaKeyword(): Expr {
		this.expect("kw:lambda", "lambda");
		const params: string[] = [];
		for (;;) {
			const token = this.bump();
			if (!validAsIdentifier(token.kind))
				throw this.error(`expected lambda parameter, got ${token.kind}`);
			params.push(identifierText(this.text(token), token.kind));
			if (!this.eat("Comma")) break;
			if (this.peek() === "Colon") break;
		}
		this.expect("Colon", ":");
		const body = this.tryBareListLambda() ?? this.parseLambdaBody();
		return { node: "Lambda", args: params, expr: body };
	}

	private parsePositional(): Expr {
		this.expect("Hash", "#");
		const token = this.bump();
		if (token.kind !== "Number" || !isDecimalLiteral(this.text(token))) {
			throw this.error(
				`expected decimal integer after '#', got ${JSON.stringify(this.text(token))}`,
			);
		}
		return { node: "PositionalRef", index: Number(this.text(token)) };
	}

	parseBraceDictOrPlaceholder(): Expr {
		const start = this.peek0.start;
		this.expect("LBrace", "{");
		if (this.eat("RBrace")) return this.wrap({ node: "Dict", items: [] }, start);
		const first = this.parseExpr(0);
		if (this.eat("Colon")) {
			const items: [Expr, Expr][] = [[first, this.parseExpr(0)]];
			while (this.eat("Comma")) {
				if (this.peek() === "RBrace") break;
				const key = this.parseExpr(0);
				this.expect("Colon", ":");
				items.push([key, this.parseExpr(0)]);
			}
			this.expect("RBrace", "}");
			return this.wrap({ node: "Dict", items }, start);
		}
		this.expect("RBrace", "}");
		return this.wrap({ node: "Placeholder", expr: first }, start);
	}

	private parseSingleArgArrowLambda(): Expr {
		const start = this.peek0.start;
		const head = this.bump();
		this.expect("Arrow", "->");
		const body = this.parseLambdaBody();
		return this.wrap(
			{ node: "Lambda", args: [identifierText(this.text(head), head.kind)], expr: body },
			start,
		);
	}

	/** A `{…}` body is one expression where it parses as one, else a block. */
	private parseLambdaBody(): Expr | Statement {
		if (this.peek() === "LBrace") {
			return this.tryAlt<Expr | Statement>([(p) => p.parseExpr(0), (p) => p.parseBlock()]);
		}
		return this.parseExpr(0);
	}

	/** `IDENT (, IDENT)* ,? -> body`, probed without moving the cursor. */
	private tryBareListLambda(): Expr | null {
		if (!validAsIdentifier(this.peek())) return null;
		const start = this.peek0.start;
		const names = this.safeProbe((): { names: string[]; end: number } | null => {
			const probe = this.probe(this.peek0.start);
			const found: string[] = [];
			const first = probe.next();
			if (!validAsIdentifier(first.kind)) return null;
			found.push(identifierText(this.src.slice(first.start, first.end), first.kind));
			for (;;) {
				const token = probe.next();
				if (token.kind === "Arrow") return { names: found, end: probe.pos };
				if (token.kind !== "Comma") return null;
				const after = probe.next();
				if (after.kind === "Arrow") return { names: found, end: probe.pos };
				if (!validAsIdentifier(after.kind)) return null;
				found.push(identifierText(this.src.slice(after.start, after.end), after.kind));
			}
		}, null);
		if (names === null) return null;
		this.setLexerPos(names.end);
		const body = this.parseLambdaBody();
		return this.wrap({ node: "Lambda", args: names.names, expr: body }, start);
	}

	/** `(…)`: a lambda head where `->` follows, else parens or a tuple. */
	private parseParenOrLambda(): Expr {
		const head = this.safeProbe((): { names: string[]; end: number } | null => {
			const probe = this.probe(this.peek0.start);
			probe.next();
			const names: string[] = [];
			let next = probe.next();
			if (next.kind !== "RParen") {
				for (;;) {
					if (!validAsIdentifier(next.kind)) return null;
					names.push(identifierText(this.src.slice(next.start, next.end), next.kind));
					const after = probe.next();
					if (after.kind === "RParen") break;
					if (after.kind !== "Comma") return null;
					next = probe.next();
					if (next.kind === "RParen") break;
				}
			}
			return probe.next().kind === "Arrow" ? { names, end: probe.pos } : null;
		}, null);
		if (head !== null) {
			this.setLexerPos(head.end);
			return { node: "Lambda", args: head.names, expr: this.parseLambdaBody() };
		}
		this.expect("LParen", "(");
		if (this.peek() === "RParen") throw this.error("empty parentheses are not a valid expression");
		if (
			this.peek() === "kw:select" ||
			(this.peek() === "kw:with" && this.peekNext() !== "RParen")
		) {
			if (this.peek() === "kw:select" && canStartExpression(this.peekNext())) {
				throw this.error("SELECT queries are not supported in Hog");
			}
		}
		const first = this.parseExpr(0);
		if (this.eat("Comma")) {
			const exprs = [first];
			if (this.peek() !== "RParen") {
				for (;;) {
					exprs.push(this.parseExpr(0));
					if (!this.eat("Comma")) break;
					if (this.peek() === "RParen") break;
				}
			}
			this.expect("RParen", ")");
			return { node: "Tuple", exprs };
		}
		this.expect("RParen", ")");
		return first;
	}

	private parseArrayLiteral(): Expr {
		this.expect("LBracket", "[");
		const exprs: Expr[] = [];
		if (this.peek() !== "RBracket") {
			for (;;) {
				exprs.push(this.parseExpr(0));
				if (!this.eat("Comma")) break;
				if (this.peek() === "RBracket") break;
			}
		}
		this.expect("RBracket", "]");
		return { node: "Array", exprs };
	}

	/**
	 * An identifier-led primary: a named argument (`name := value`), a call
	 * (`f(args)`, `f(params)(args)`), or a Field whose chain takes every
	 * `.identifier` that follows.
	 */
	private parseIdentLead(): Expr {
		const head = this.bump();
		const name = identifierText(this.text(head), head.kind);
		if (this.peek() === "ColonEquals") {
			this.bump();
			return { node: "NamedArgument", name, value: this.parseExpr(BP_ALIAS) };
		}
		if (
			this.peek() === "LParen" &&
			this.stopPostfixCallBeforeColonEquals &&
			this.parenBlockThenColonEquals(this.peek0.end)
		) {
			return { node: "Field", chain: [name] };
		}
		if (this.peek() === "LParen") {
			if (this.parenFollowedByLParen()) {
				const parametric = this.attempt(() => this.parseParametricCall(name));
				if (parametric !== null) return parametric;
			}
			this.bump();
			const { distinct, args } = this.parseFunctionArgs();
			this.expect("RParen", ")");
			if (
				this.peek() === "kw:over" ||
				this.peek() === "kw:within" ||
				(this.peek() === "kw:filter" &&
					this.peekNext() === "LParen" &&
					this.kindAfterNext() === "kw:where")
			) {
				throw this.error("Window functions, FILTER and WITHIN GROUP are not supported in Hog");
			}
			return distinct ? { node: "Call", name, args, distinct: true } : { node: "Call", name, args };
		}
		const chain: string[] = [name];
		while (this.peek() === "Dot") {
			if (this.peekNext() === "Number") break;
			this.bump();
			const part = this.bump();
			if (part.kind === "Asterisk") {
				chain.push("*");
				break;
			}
			if (!validAsIdentifier(part.kind)) {
				throw new HogSyntaxError(
					`expected identifier after '.', got ${part.kind}`,
					part.start,
					part.end,
				);
			}
			chain.push(identifierText(this.text(part), part.kind));
		}
		return { node: "Field", chain };
	}

	private parseParametricCall(name: string): Expr {
		this.expect("LParen", "(");
		const params = this.parseArgList();
		this.expect("RParen", ")");
		this.expect("LParen", "(");
		const { distinct, args } = this.parseFunctionArgs();
		this.expect("RParen", ")");
		if (this.peek() === "kw:over") throw this.error("Window functions are not supported in Hog");
		return distinct
			? { node: "Call", name, params, args, distinct: true }
			: { node: "Call", name, params, args };
	}

	/** A named call's arguments, with the grammar's `DISTINCT` marker. */
	private parseFunctionArgs(): { distinct: boolean; args: Expr[] } {
		const distinctHeadsEmptyCall = this.peekNext() === "LParen" && this.peekLParenIsEmpty();
		const distinct =
			this.peek() === "kw:distinct" &&
			this.peekNext() !== "Comma" &&
			!PURE_INFIX.has(this.peekNext()) &&
			!distinctHeadsEmptyCall;
		if (distinct) this.bump();
		if (this.peek() === "kw:order" && this.peekNext() === "kw:by") {
			throw this.error("ORDER BY in a function's arguments is not supported in Hog");
		}
		const args = this.parseArgList();
		if (this.peek() === "kw:order" && this.peekNext() === "kw:by") {
			throw this.error("ORDER BY in a function's arguments is not supported in Hog");
		}
		return { distinct, args };
	}

	private parseArgList(): Expr[] {
		const args: Expr[] = [];
		if (this.peek() === "RParen") return args;
		for (;;) {
			args.push(this.parseCallArgument());
			if (!this.eat("Comma")) break;
			if (this.peek() === "RParen") break;
			if (this.peek() === "kw:order" && this.peekNext() === "kw:by") break;
		}
		return args;
	}

	private parseCallArgument(): Expr {
		if (validAsIdentifier(this.peek()) && this.peekNext() === "ColonEquals") {
			const start = this.peek0.start;
			const name = this.bump();
			this.bump();
			const value = this.parseExpr(0);
			const named: Expr = {
				node: "NamedArgument",
				name: identifierText(this.text(name), name.kind),
				value,
			};
			return this.pratt(named, 0, start);
		}
		if (
			this.peek() === "kw:select" &&
			canStartExpression(this.peekNext()) &&
			this.peekNext() !== "LParen"
		) {
			throw this.error("SELECT queries are not supported in Hog");
		}
		return this.parseExpr(0);
	}

	private parsePostfix(kind: TokenKind, lhs: Expr): Expr {
		switch (kind) {
			case "LParen": {
				this.bump();
				const args = this.parseArgList();
				this.expect("RParen", ")");
				// `(f)({x})` is the call `f({x})`, as ANTLR's ColumnExprCallSelect has it.
				const [only] = args;
				if (
					args.length === 1 &&
					only?.node === "Placeholder" &&
					lhs.node === "Field" &&
					lhs.chain.length === 1
				) {
					return { node: "Call", name: String(lhs.chain[0]), args };
				}
				return { node: "ExprCall", expr: lhs, args };
			}
			case "LBracket": {
				this.bump();
				if (this.eat("Colon")) {
					const end = this.peek() === "RBracket" ? undefined : this.parseExpr(0);
					this.expect("RBracket", "]");
					return end === undefined
						? { node: "ArraySlice", array: lhs }
						: { node: "ArraySlice", array: lhs, end_expr: end };
				}
				const first = this.parseExpr(0);
				if (this.eat("Colon")) {
					const end = this.peek() === "RBracket" ? undefined : this.parseExpr(0);
					this.expect("RBracket", "]");
					return end === undefined
						? { node: "ArraySlice", array: lhs, start_expr: first }
						: { node: "ArraySlice", array: lhs, start_expr: first, end_expr: end };
				}
				this.expect("RBracket", "]");
				return { node: "ArrayAccess", array: lhs, property: first };
			}
			case "DoubleColon": {
				this.bump();
				const target = this.bump();
				const keyword = keywordOf(target.kind);
				let typeName: string;
				if (target.kind === "Ident" || target.kind === "QuotedIdent") {
					typeName = asciiLowercase(identifierText(this.text(target), target.kind));
				} else if (
					keyword !== null &&
					(INTERVAL_UNITS.has(keyword) ||
						["date", "time", "timestamp", "interval"].includes(keyword))
				) {
					typeName = asciiLowercase(this.text(target));
				} else {
					throw new HogSyntaxError(
						`invalid type cast target ${target.kind} (a reserved keyword cannot be used as a type name here)`,
						target.start,
						target.end,
					);
				}
				// `WITH [LOCAL] TIME ZONE`, only where all of it follows: a bare
				// `WITH` is left to what encloses the cast.
				if (this.peekIsWithTimeZone()) {
					this.bump();
					typeName += this.eat("kw:local") ? " with local" : " with";
					this.expect("kw:time", "TIME");
					this.expect("kw:zone", "ZONE");
					typeName += " time zone";
				}
				return { node: "TypeCast", expr: lhs, type_name: typeName };
			}
			case "Dot":
			case "NullProperty": {
				const nullish = kind === "NullProperty";
				this.bump();
				if (nullish && this.eat("LBracket")) {
					const property = this.parseExpr(0);
					this.expect("RBracket", "]");
					return { node: "ArrayAccess", array: lhs, property, nullish: true };
				}
				const part = this.bump();
				const text = this.text(part);
				if (part.kind === "Number") {
					if (!isDecimalLiteral(text)) {
						throw this.error(
							`expected decimal integer after '${nullish ? "?." : "."}', got ${JSON.stringify(text)}`,
						);
					}
					return nullish
						? { node: "TupleAccess", tuple: lhs, index: Number(text), nullish: true }
						: { node: "TupleAccess", tuple: lhs, index: Number(text) };
				}
				if (validAsIdentifier(part.kind)) {
					const property = constant(identifierText(text, part.kind));
					return nullish
						? { node: "ArrayAccess", array: lhs, property, nullish: true }
						: { node: "ArrayAccess", array: lhs, property };
				}
				throw this.error(
					`expected identifier or number after '${nullish ? "?." : "."}', got ${part.kind}`,
				);
			}
			default:
				throw this.error(`unexpected postfix ${kind}`);
		}
	}

	/** IN / LIKE / BETWEEN / IS / ternary / AS: null where `kind` starts none of them here. */
	private trySpecialInfix(kind: TokenKind, lhs: Expr, minBp: number, start: number): Expr | null {
		switch (kind) {
			case "kw:ignore":
				if (this.peekNext() !== "kw:nulls" || BP_IGNORE_NULLS < minBp) return null;
				this.bump();
				this.bump();
				return lhs;
			case "kw:is": {
				let distinctForm = false;
				let nullForm = false;
				const next = this.peekNext();
				if (next === "kw:null") nullForm = true;
				else if (next === "kw:distinct") distinctForm = true;
				else if (next === "kw:not") {
					const after = this.kindAfterNext();
					nullForm = after === "kw:null";
					distinctForm = after === "kw:distinct";
				}
				if (!distinctForm && !nullForm) return null;
				if ((distinctForm ? BP_IS_DISTINCT_FROM : BP_IS_NULL) < minBp) return null;
				this.bump();
				const negated = this.eat("kw:not");
				if (this.eat("kw:distinct")) {
					this.expect("kw:from", "FROM");
					const right = this.parseExpr(BP_IS_DISTINCT_FROM + 1);
					return { node: "IsDistinctFrom", left: lhs, right, negated };
				}
				this.expect("kw:null", "NULL");
				return {
					node: "CompareOperation",
					left: lhs,
					right: constant(null),
					op: negated ? "!=" : "==",
					is_null_comparison_style: true,
				};
			}
			case "kw:not": {
				const next = this.peekNext();
				if (next === "kw:between") {
					if (BP_BETWEEN < minBp) return null;
					this.bump();
					this.bump();
					const { low, high } = this.parseBetweenBody();
					return this.wrap({ node: "BetweenExpr", expr: lhs, low, high, negated: true }, start);
				}
				if (next === "kw:in") {
					if (BP_COMPARE < minBp) return null;
					this.bump();
					this.bump();
					const { cohort, rhs } = this.parseInRhs();
					return compare(lhs, cohort ? "not in cohort" : "not in", rhs);
				}
				if (next === "kw:like" || next === "kw:ilike") {
					if (BP_COMPARE < minBp) return null;
					this.bump();
					this.bump();
					const rhs = this.parseExpr(BP_COMPARE + 1);
					return compare(lhs, next === "kw:like" ? "not like" : "not ilike", rhs);
				}
				return null;
			}
			case "kw:between": {
				if (BP_BETWEEN < minBp) return null;
				this.bump();
				const { low, high } = this.parseBetweenBody();
				return this.wrap({ node: "BetweenExpr", expr: lhs, low, high, negated: false }, start);
			}
			case "kw:in": {
				if (BP_COMPARE < minBp) return null;
				this.bump();
				const { cohort, rhs } = this.parseInRhs();
				return compare(lhs, cohort ? "in cohort" : "in", rhs);
			}
			case "kw:like":
			case "kw:ilike": {
				if (BP_COMPARE < minBp) return null;
				this.bump();
				const rhs = this.parseExpr(BP_COMPARE + 1);
				return compare(lhs, kind === "kw:like" ? "like" : "ilike", rhs);
			}
			case "QMark": {
				if (BP_TERNARY < minBp) return null;
				this.bump();
				const then = this.parseExpr(0);
				this.expect("Colon", ":");
				const otherwise = this.parseExpr(BP_TERNARY);
				return { node: "Call", name: "if", args: [lhs, then, otherwise] };
			}
			case "kw:as":
				return this.parseAlias(lhs, minBp, start);
			default:
				return null;
		}
	}

	private parseAlias(lhs: Expr, minBp: number, start: number): Expr | null {
		if (BP_ALIAS < minBp) return null;
		if (this.peek0.start === this.castAsStop) return null;
		const next = this.peekNext();
		const target =
			next === "Ident" ||
			next === "QuotedIdent" ||
			next === "String" ||
			(isKeyword(next) &&
				(validAsIdentifier(next) || ["kw:true", "kw:false", "kw:null"].includes(next)));
		if (!target) return null;
		if (next === "kw:lambda" && this.lambdaBodyFollows()) return null;
		if ((next === "Ident" || isKeyword(next)) && this.kindAfterNext() === "Arrow") return null;
		this.bump();
		const token = this.bump();
		const raw = this.text(token);
		const alias = token.kind === "String" ? unquoteString(raw) : identifierText(raw, token.kind);
		const quoted = token.kind === "QuotedIdent" || token.kind === "String";
		if (!quoted && ["true", "false", "null", "team_id"].includes(alias.toLowerCase())) {
			throw new HogSyntaxError(
				`"${raw}" cannot be an alias or identifier, as it's a reserved keyword`,
				start,
				token.end,
			);
		}
		this.afterBareAlias = true;
		return { node: "Alias", expr: lhs, alias };
	}

	private lambdaBodyFollows(): boolean {
		return this.safeProbe(() => {
			const probe = this.probe(this.peek1.end);
			for (;;) {
				const kind = probe.next().kind;
				if (kind === "Colon") return true;
				if (kind !== "Ident" && kind !== "QuotedIdent") return false;
				const after = probe.next().kind;
				if (after === "Colon") return true;
				if (after !== "Comma") return false;
			}
		}, false);
	}

	/** `IN`'s right-hand side, with `COHORT` where a value follows it. */
	private parseInRhs(): { cohort: boolean; rhs: Expr } {
		const checkpoint = this.checkpoint();
		if (this.peek() === "kw:cohort") {
			const next = this.peekNext();
			const terminator =
				["Eof", "Comma", "RParen", "RBracket", "RBrace", "Semicolon"].includes(next) ||
				[
					"kw:from",
					"kw:where",
					"kw:prewhere",
					"kw:having",
					"kw:qualify",
					"kw:window",
					"kw:limit",
					"kw:offset",
					"kw:union",
					"kw:intersect",
					"kw:except",
					"kw:settings",
					"kw:order",
					"kw:group",
				].includes(next);
			if (!terminator) {
				this.bump();
				const rhs = this.attemptExpr(BP_COMPARE + 1);
				if (
					rhs !== null &&
					![
						"Number",
						"String",
						"Ident",
						"QuotedIdent",
						"kw:null",
						"kw:inf",
						"kw:nan",
						"kw:true",
						"kw:false",
					].includes(this.peek())
				) {
					return { cohort: true, rhs };
				}
				this.restore(checkpoint);
			}
		}
		return { cohort: false, rhs: this.parseExpr(BP_COMPARE + 1) };
	}

	private parseBetweenBody(): { low: Expr; high: Expr } {
		const low = this.parseExpr(BP_BETWEEN);
		this.expect("kw:and", "AND");
		const high = this.parseExpr(BP_BETWEEN + 1);
		return { low, high };
	}

	// ---- Statements ----------------------------------------------------

	private parseDeclaration(): Statement {
		const start = this.peek0.start;
		const declaration = this.peek() === "kw:let" ? this.parseVarDecl() : this.parseStatement();
		return this.wrap(declaration, start);
	}

	/** A statement's right-hand side, where a trailing `(…) :=` or a failing operator starts the next statement. */
	private parseStmtRhs(): Expr {
		const previousPostfix = this.stopPostfixCallBeforeColonEquals;
		const previousRecover = this.stmtRhsRecover;
		this.stopPostfixCallBeforeColonEquals = true;
		this.stmtRhsRecover = true;
		try {
			return this.parseExpr(0);
		} finally {
			this.stopPostfixCallBeforeColonEquals = previousPostfix;
			this.stmtRhsRecover = previousRecover;
		}
	}

	private identifierToken(what: string): string {
		const token = this.bump();
		if (!validAsIdentifier(token.kind)) {
			throw new HogSyntaxError(`expected ${what}, got ${token.kind}`, token.start, token.end);
		}
		return identifierText(this.text(token), token.kind);
	}

	private parseVarDecl(): Statement {
		this.expect("kw:let", "let");
		const name = this.identifierToken("variable name after `let`");
		let expr: Expr | null = null;
		if (this.eat("ColonEquals")) {
			const checkpoint = this.checkpoint();
			const value = this.parseStmtRhs();
			if (this.peek() === "ColonEquals") {
				// `let x := y * (z) := 3`: the shortest value, then a new assignment.
				this.restore(checkpoint);
				const start = this.peek0.start;
				const primary = this.attempt(() => this.parsePrefix());
				if (primary !== null) {
					expr = this.wrap(primary, start);
				} else {
					this.restore(checkpoint);
					expr = this.parseStmtRhs();
				}
			} else {
				expr = value;
			}
		}
		return { node: "VariableDeclaration", name, expr };
	}

	private parseStatement(): Statement {
		const start = this.peek0.start;
		return this.wrap(
			this.nested(() => this.parseStatementInner()),
			start,
		);
	}

	private parseStatementInner(): Statement {
		const kind = this.peek();
		switch (kind) {
			case "kw:return": {
				const next = this.peekNext();
				const valueFollows =
					(!PURE_INFIX.has(next) || (next === "Dot" && !this.dotNextIsChainLink())) &&
					!(next === "LParen" && this.peekLParenIsEmpty());
				if (valueFollows) return this.parseReturn();
				break;
			}
			case "kw:throw": {
				this.bump();
				const expr = this.parseStmtRhs();
				this.eat("Semicolon");
				return { node: "ThrowStatement", expr };
			}
			case "kw:try":
				return this.parseTryCatch();
			case "kw:if":
				return this.tryAlt<Statement>([(p) => p.parseIf(), (p) => p.parseExprOrAssignment()]);
			case "kw:while": {
				this.bump();
				this.expect("LParen", "(");
				const expr = this.parseExpr(0);
				this.expect("RParen", ")");
				const body = this.parseStatement();
				this.eat("Semicolon");
				return { node: "WhileStatement", expr, body };
			}
			case "kw:for":
				return this.tryAlt<Statement>([(p) => p.parseFor(), (p) => p.parseExprOrAssignment()]);
			case "kw:fn":
			case "kw:fun":
				return this.parseFunction();
			case "LBrace":
				if (this.braceFollowedByDotOrEmptyCall()) return this.parseExprOrAssignment();
				return this.tryAlt<Statement>([
					(p) => p.parseBraceLvalueAssignment(),
					(p) => p.parseBlock(),
					(p) => p.parseExprOrAssignment(),
				]);
			case "Semicolon":
				this.bump();
				return { node: "ExprStatement", expr: null };
			default:
				// An expression or an assignment: below, with `return` before no value.
				break;
		}
		return this.parseExprOrAssignment();
	}

	private parseReturn(): Statement {
		this.expect("kw:return", "return");
		let expr: Expr | null = null;
		if (startsReturnValue(this.peek())) {
			const checkpoint = this.checkpoint();
			const value = this.attempt(() => this.parseStmtRhs());
			if (value !== null && this.peek() === "ColonEquals") {
				// The shortest value that leaves the `:=` its own statement.
				this.restore(checkpoint);
				const start = this.peek0.start;
				if (this.peek() === "Asterisk") {
					this.bump();
					expr = this.wrap({ node: "Field", chain: ["*"] }, start);
				} else if (
					(this.peek() === "Ident" || this.peek() === "QuotedIdent" || isKeyword(this.peek())) &&
					this.peekNext() !== "Dot" &&
					this.peekNext() !== "NullProperty"
				) {
					const token = this.bump();
					expr = this.wrap(
						{ node: "Field", chain: [identifierText(this.text(token), token.kind)] },
						start,
					);
				}
			} else if (value !== null) {
				expr = value;
			}
		}
		this.eat("Semicolon");
		return { node: "ReturnStatement", expr };
	}

	private parseIf(): Statement {
		this.expect("kw:if", "if");
		this.expect("LParen", "(");
		const expr = this.parseExpr(0);
		this.expect("RParen", ")");
		const then = this.parseStatement();
		const otherwise = this.eat("kw:else") ? this.parseStatement() : null;
		// PostHog's IfStatement names its branch `then`; nothing awaits a tree.
		// oxlint-disable-next-line unicorn/no-thenable
		return { node: "IfStatement", expr, then, else_: otherwise };
	}

	private parseFor(): Statement {
		this.expect("kw:for", "for");
		this.expect("LParen", "(");
		if (this.peek() === "kw:let" && this.isForInShape()) {
			this.bump();
			const first = this.identifierToken("loop variable after `let`");
			let keyVar: string | null = null;
			let valueVar = first;
			if (this.eat("Comma")) {
				keyVar = first;
				valueVar = this.identifierToken("value variable");
			}
			this.expect("kw:in", "in");
			const expr = this.parseExpr(0);
			this.expect("RParen", ")");
			const body = this.parseStatement();
			this.eat("Semicolon");
			return { node: "ForInStatement", keyVar, valueVar, expr, body };
		}
		const initializer = this.peek() !== "Semicolon" ? this.parseForClause() : null;
		this.expect("Semicolon", ";");
		const condition = this.peek() !== "Semicolon" ? this.parseExpr(0) : null;
		this.expect("Semicolon", ";");
		const increment = this.peek() !== "RParen" ? this.parseForClause() : null;
		this.expect("RParen", ")");
		const body = this.parseStatement();
		this.eat("Semicolon");
		return { node: "ForStatement", initializer, condition, increment, body };
	}

	private isForInShape(): boolean {
		return this.safeProbe(() => {
			const probe = this.probe(this.peek0.start);
			if (probe.next().kind !== "kw:let") return false;
			if (!validAsIdentifier(probe.next().kind)) return false;
			const next = probe.next().kind;
			if (next === "kw:in") return true;
			if (next !== "Comma") return false;
			if (!validAsIdentifier(probe.next().kind)) return false;
			return probe.next().kind === "kw:in";
		}, false);
	}

	private parseForClause(): Statement | Expr {
		const start = this.peek0.start;
		if (this.peek() === "kw:let") {
			this.bump();
			const name = this.identifierToken("variable name after `let`");
			const expr = this.eat("ColonEquals") ? this.parseStmtRhs() : null;
			return this.wrap({ node: "VariableDeclaration", name, expr }, start);
		}
		if (validAsIdentifier(this.peek()) && this.peekNext() === "ColonEquals") {
			return this.wrap(this.parseBareAssignment(false), start);
		}
		const expr = this.parseExpr(0);
		if (this.eat("ColonEquals")) {
			return this.wrap(
				{ node: "VariableAssignment", left: expr, right: this.parseStmtRhs() },
				start,
			);
		}
		return expr;
	}

	private parseFunction(): Statement {
		this.bump();
		const name = this.identifierToken("function name");
		this.expect("LParen", "(");
		const params: string[] = [];
		if (this.peek() !== "RParen") {
			for (;;) {
				// A parameter is a nestedIdentifier, its parts joined with dots.
				const parts = [this.identifierToken("parameter name")];
				while (this.eat("Dot")) parts.push(this.identifierToken("parameter name"));
				params.push(parts.join("."));
				if (!this.eat("Comma")) break;
				if (this.peek() === "RParen") break;
			}
		}
		this.expect("RParen", ")");
		return { node: "Function", name, params, body: this.parseBlock() };
	}

	private parseTryCatch(): Statement {
		this.expect("kw:try", "try");
		const tryStmt = this.parseBlock();
		const catches: [string | null, string | null, Block][] = [];
		while (this.eat("kw:catch")) {
			let variable: string | null = null;
			let type: string | null = null;
			if (this.eat("LParen")) {
				variable = this.identifierToken("catch variable name");
				if (this.eat("Colon")) type = this.identifierToken("catch type name");
				this.expect("RParen", ")");
			}
			catches.push([variable, type, this.parseBlock()]);
		}
		const finallyStmt = this.eat("kw:finally") ? this.parseBlock() : null;
		return { node: "TryCatchStatement", try_stmt: tryStmt, catches, finally_stmt: finallyStmt };
	}

	/** Does the `{…}` at peek0 carry a postfix that cannot itself start a statement? */
	private braceFollowedByDotOrEmptyCall(): boolean {
		return this.safeProbe(() => {
			const probe = this.probe(this.peek0.end);
			if (!Parser.skipBalanced(probe)) return false;
			const next = probe.next().kind;
			if (next === "Dot") return probe.next().kind !== "Number";
			if (next === "LParen") return probe.next().kind === "RParen" && probe.next().kind !== "Arrow";
			return false;
		}, false);
	}

	parseBlock(): Block {
		const start = this.peek0.start;
		this.expect("LBrace", "{");
		const declarations: Statement[] = [];
		while (this.peek() !== "RBrace" && this.peek() !== "Eof") {
			if (this.eat("Semicolon")) continue;
			declarations.push(this.parseDeclaration());
		}
		this.expect("RBrace", "}");
		return this.wrap({ node: "Block", declarations }, start);
	}

	private parseBraceLvalueAssignment(): Statement {
		const statement = this.parseExprOrAssignment();
		if (statement.node !== "VariableAssignment")
			throw this.error("`{…}`-led statement is not a varAssignment");
		return statement;
	}

	/** `name := value`, as a statement or a for-loop clause. */
	private parseBareAssignment(statement: boolean): Statement {
		const start = this.peek0.start;
		const end = this.peek0.end;
		const head = this.bump();
		const name = identifierText(this.text(head), head.kind);
		this.bump();
		let right = this.parseStmtRhs();
		if (statement && this.eat("ColonEquals")) {
			// `a := 1 := 2`: the first pair is the target.
			const outer = this.parseStmtRhs();
			this.eat("Semicolon");
			return {
				node: "VariableAssignment",
				left: { node: "NamedArgument", name, value: right },
				right: outer,
			};
		}
		if (canExtendNamedArgument(this.peek())) {
			const previousPostfix = this.stopPostfixCallBeforeColonEquals;
			const previousRecover = this.stmtRhsRecover;
			this.stopPostfixCallBeforeColonEquals = true;
			this.stmtRhsRecover = true;
			let extended: Expr;
			try {
				extended = this.pratt({ node: "NamedArgument", name, value: right }, 0, start);
			} finally {
				this.stopPostfixCallBeforeColonEquals = previousPostfix;
				this.stmtRhsRecover = previousRecover;
			}
			if (extended.node !== "NamedArgument") {
				if (!statement) return extended as unknown as Statement;
				this.eat("Semicolon");
				return { node: "ExprStatement", expr: extended };
			}
			right = extended.value;
		}
		if (statement) this.eat("Semicolon");
		const left: Field = { node: "Field", chain: [name], start, end };
		return { node: "VariableAssignment", left, right };
	}

	private parseExprOrAssignment(): Statement {
		if (validAsIdentifier(this.peek()) && this.peekNext() === "ColonEquals") {
			return this.parseBareAssignment(true);
		}
		const previousRecover = this.stmtRhsRecover;
		this.stmtRhsRecover = true;
		let expr: Expr;
		try {
			expr = this.parseExpr(0);
		} finally {
			this.stmtRhsRecover = previousRecover;
		}
		if (this.eat("ColonEquals")) {
			const right = this.parseStmtRhs();
			this.eat("Semicolon");
			return { node: "VariableAssignment", left: expr, right };
		}
		this.eat("Semicolon");
		return { node: "ExprStatement", expr };
	}
}

function compare(left: Expr, op: CompareOp, right: Expr): Expr {
	return { node: "CompareOperation", left, right, op };
}

function buildInfix(op: InfixOp, left: Expr, right: Expr): Expr {
	switch (op) {
		case "+":
		case "-":
		case "*":
		case "/":
		case "%":
			return { node: "ArithmeticOperation", left, right, op };
		case "||": {
			const args = [left, right].flatMap((side) =>
				side.node === "Call" && side.name === "concat" ? side.args : [side],
			);
			return { node: "Call", name: "concat", args };
		}
		case "<=>":
			return { node: "IsDistinctFrom", left, right, negated: true };
		case "and":
		case "or": {
			const node = op === "and" ? "And" : "Or";
			const exprs = [left, right].flatMap((side) => (side.node === node ? side.exprs : [side]));
			return { node, exprs };
		}
		case "??":
			return { node: "Call", name: "ifNull", args: [left, right] };
		default:
			return compare(left, op, right);
	}
}

function canExtendNamedArgument(kind: TokenKind): boolean {
	return (
		INFIX[kind] !== undefined ||
		POSTFIX.has(kind) ||
		[
			"kw:between",
			"kw:in",
			"kw:cohort",
			"kw:like",
			"kw:ilike",
			"kw:is",
			"kw:not",
			"kw:ignore",
		].includes(kind)
	);
}

/** Can `kind` begin a `return`'s value, rather than the next declaration? */
function startsReturnValue(kind: TokenKind): boolean {
	return ![
		"Semicolon",
		"RBrace",
		"RParen",
		"RBracket",
		"Comma",
		"Eof",
		"kw:let",
		"kw:while",
		"kw:fn",
		"kw:fun",
		"kw:throw",
		"kw:try",
		"kw:catch",
		"kw:finally",
	].includes(kind);
}

function intervalCallName(unit: string): string | null {
	const lower = unit.toLowerCase();
	if (lower === "yyyy") return "toIntervalYear";
	const singular = lower.replace(/s+$/, "");
	const names: Record<string, string> = {
		second: "toIntervalSecond",
		minute: "toIntervalMinute",
		hour: "toIntervalHour",
		day: "toIntervalDay",
		week: "toIntervalWeek",
		month: "toIntervalMonth",
		quarter: "toIntervalQuarter",
		year: "toIntervalYear",
	};
	return names[singular] ?? null;
}

/** Runs `parse`, any syntax error it throws made fatal (`into_fatal`). */
function fatally<T>(parse: () => T): T {
	try {
		return parse();
	} catch (error) {
		if (error instanceof HogSyntaxError) error.fatal = true;
		throw error;
	}
}

/** `INTERVAL '<count> <unit>'`, checked as PostHog's visitor checks it. */
function intervalFromString(count: string, unit: string, token: Token): Expr {
	const fail = (message: string) => {
		const error = new HogSyntaxError(message, token.start, token.end);
		error.fatal = true;
		return error;
	};
	if (!/^[0-9]+$/.test(count))
		throw fail(`Unsupported interval count: '${count}' is not a valid integer`);
	if (BigInt(count) > 9223372036854775807n)
		throw fail(`Unsupported interval count: '${count}' is too large`);
	const name = /^(second|minute|hour|day|week|month|quarter|year)s?$/.test(unit)
		? intervalCallName(unit)
		: null;
	if (name === null) throw fail(`Unsupported interval unit: ${unit}`);
	return { node: "Call", name, args: [constant(Number(count))] };
}

/**
 * A template string's body, `src[bodyStart, bodyEnd)`: literal text and
 * `{expr}` blocks, as one Constant, the one expression, or a `concat` of the
 * pieces (`parse_template_body`).
 */
export function parseTemplateBody(src: string, bodyStart: number, bodyEnd: number): Expr {
	const chunks: Expr[] = [];
	let literal = "";
	let literalStart = bodyStart;
	const flush = (at: number) => {
		if (literal !== "")
			chunks.push({ node: "Constant", value: literal, start: literalStart, end: at });
		literal = "";
	};
	let i = bodyStart;
	while (i < bodyEnd) {
		const c = src[i] as string;
		if (c === "\\" && i + 1 < bodyEnd) {
			const next = src[i + 1] as string;
			const simple: Record<string, string> = {
				"{": "{",
				"}": "}",
				"'": "'",
				"\\": "\\",
				n: "\n",
				t: "\t",
				r: "\r",
				b: "\b",
				f: "\f",
				a: "\u0007",
				v: "\u000b",
			};
			const decoded = simple[next];
			if (decoded !== undefined) {
				literal += decoded;
				i += 2;
				continue;
			}
			if (next === "0") {
				i += 2;
				continue;
			}
			if (next === "x") {
				// `\xHH` stays as written.
				literal += "\\";
				i += 1;
				continue;
			}
			// An unknown `\X` ends the literal chunk and is dropped.
			flush(i);
			const escaped = String.fromCodePoint(src.codePointAt(i + 1) as number);
			i += 1 + escaped.length;
			literalStart = i;
			continue;
		}
		if (c === "{") {
			flush(i);
			const scan = new Lexer(src, i + 1);
			let depth = 1;
			let close = -1;
			while (close === -1) {
				const token = scan.next();
				if (token.kind === "LBrace") depth++;
				else if (token.kind === "RBrace") {
					if (--depth === 0) close = token.start;
				} else if (token.kind === "Eof") {
					throw new HogSyntaxError("expected `}` to close template expression", i, bodyEnd);
				}
			}
			const sub = new Parser(src.slice(0, close), i + 1);
			const expr = sub.parseExpr(0);
			sub.expectTemplateClose();
			chunks.push(expr);
			i = close + 1;
			literalStart = i;
			continue;
		}
		const codePoint = String.fromCodePoint(src.codePointAt(i) as number);
		literal += codePoint;
		i += codePoint.length;
	}
	flush(i);
	if (chunks.length === 0) {
		const end = bodyEnd < src.length ? bodyEnd + 1 : bodyEnd;
		return { node: "Constant", value: "", start: Math.max(bodyStart - 2, 0), end };
	}
	if (chunks.length === 1) return chunks[0] as Expr;
	return { node: "Call", name: "concat", args: chunks };
}

// ---- Public API ----------------------------------------------------------

/** A Hog program: statements and declarations. */
export function parseProgram(source: string): Program {
	return guardStack(() => {
		const parser = new Parser(withoutByteOrderMark(source));
		const program = parser.parseProgram();
		parser.expectEof();
		return refuseUnsupported(program);
	});
}

/** One expression, HogQL's `parse_expr`. */
export function parseExpr(source: string): Expr {
	return guardStack(() => {
		const parser = new Parser(withoutByteOrderMark(source));
		const expr = parser.parseExpression();
		parser.expectEof();
		return refuseUnsupported(expr);
	});
}

/**
 * The source past a leading byte-order mark, which PostHog's parsers read as
 * zero-width: positions count from the character after it (`leading_bom_bytes`).
 * Anywhere else, the mark is whitespace.
 */
function withoutByteOrderMark(source: string): string {
	return source.startsWith("\uFEFF") ? source.slice(1) : source;
}

/**
 * A stack that runs out before the depth limit, as a Worker's smaller one
 * may, is the same refusal as the limit's.
 */
function guardStack<T>(parse: () => T): T {
	try {
		return parse();
	} catch (error) {
		if (error instanceof RangeError) throw new HogSyntaxError("input too deeply nested");
		throw error;
	}
}

/**
 * A full template string, PostHog's `parse_string_template`: literal text
 * with `{expr}` blocks, `\{` escaping a brace. A template that is one block
 * keeps the value's type.
 */
export function parseStringTemplate(template: string): Expr {
	const source = `F'${template}`;
	return guardStack(() => {
		const expr = parseTemplateBody(source, 2, source.length);
		if (expr.start === undefined && !isPositionless(expr)) {
			expr.start = 0;
			expr.end = source.length;
		}
		return refuseUnsupported(expr);
	});
}

/** Drops `start`/`end` from a tree, for comparing shapes. */
export function clearLocations<T extends Node>(node: T): T {
	const clear = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(clear);
		if (value === null || typeof value !== "object") return value;
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			if (key !== "start" && key !== "end" && item !== undefined) out[key] = clear(item);
		}
		return out;
	};
	return clear(node) as T;
}
