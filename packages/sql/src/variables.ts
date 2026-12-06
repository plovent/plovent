/**
 * Variables in SQL (API.md §6, §5.36): `:name` placeholders, each given a
 * value when the query is asked — an endpoint's declared variables, and
 * `POST /v0/sql`'s `variables` — spliced into the text as a literal before
 * the text is checked and compiled as any query is (`compile.ts`).
 *
 * A value never becomes SQL by itself. Its literal is written here, from its
 * type alone: a string in single quotes, each quote doubled; a finite number;
 * `TRUE` or `FALSE`; `NULL`; an instant as `TIMESTAMP '…'` in UTC; a list as
 * strings separated by commas, and only as the whole of an `IN (…)`. Each
 * literal is then parsed alone, as `SELECT <literal>`, and must come back as
 * exactly the values it was written from; it is spliced at its placeholder's
 * place with a space either side, so it cannot run into the text beside it;
 * and the text is parsed again, each literal found where it was put, whole.
 *
 * Measured on 2026-10-03, so a value's quotes are the only thing doubled:
 * DataFusion's own parser (the wasm build here, and `datafusion` 54, Basin
 * SQL's engine) and DuckDB 1.5 all read a backslash in a single-quoted string
 * as itself, `'\'` being one backslash, and a quote as the end of the string
 * unless doubled. An `E'…'` string escapes, but no literal written here is
 * one, and the space before each keeps a placeholder after an `E` from
 * becoming one.
 */

import { timestamp } from "@plovent/query";
import { SqlError } from "./compile.ts";
import { parseStatements, SqlSyntaxError } from "./parser.ts";

/** What a variable holds, and so what its literal is: by its JavaScript type. */
export type SqlValue = string | number | boolean | null | Date | readonly string[];

/** A list's values, at most: PostHog's list variables are a handful of strings. */
export const MAX_LIST_VALUES = 100;

/** A string value's characters, at most: half of what a query may hold. */
export const MAX_STRING_LENGTH = 10_000;

/** A variable's name: a letter or `_`, then letters, digits and `_`, 64 at most. */
export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

interface Position {
	line: number;
	column: number;
}

/** A `:name` placeholder, where it stands in the text. */
export interface Placeholder {
	/** Its name, without the colon. */
	name: string;
	line: number;
	column: number;
	/** Whether it is the whole of an `IN (…)` list: the one place a list may go. */
	list: boolean;
	/** Where it starts and ends in the text, as string offsets. */
	from: number;
	to: number;
}

/** The text with its values in place, and how its positions map to the text as written. */
export interface Bound {
	text: string;
	/** A position in `text` as it was in the text as written: where an error there is the author's. */
	written(at: Position): Position;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };

const isObj = (value: unknown): value is Obj =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** A placeholder's value node, `{"Value": {"value": {"Placeholder": …}, "span": …}}`, as its name and span. */
function placeholderOf(node: Json): { name: string; start: Position; end: Position } | null {
	if (!isObj(node) || !isObj(node.Value)) return null;
	const { value, span } = node.Value;
	if (!isObj(value) || typeof value.Placeholder !== "string" || !isObj(span)) return null;
	const { start, end } = span;
	if (!isObj(start) || !isObj(end)) return null;
	return {
		name: value.Placeholder,
		start: { line: Number(start.line), column: Number(start.column) },
		end: { line: Number(end.line), column: Number(end.column) },
	};
}

/** Positions, as the parser counts them — a column a character — as string offsets, and back. */
function positions(text: string) {
	const starts = [0];
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0x0a) starts.push(i + 1);
	const width = (at: number) => {
		const code = text.charCodeAt(at);
		return code >= 0xd800 && code <= 0xdbff ? 2 : 1;
	};
	return {
		offset: ({ line, column }: Position): number => {
			let at = starts[line - 1] ?? text.length;
			for (let c = 1; c < column && at < text.length; c++) at += width(at);
			return at;
		},
		position: (offset: number): Position => {
			let line = 1;
			while (line < starts.length && (starts[line] as number) <= offset) line++;
			let at = starts[line - 1] as number;
			let column = 1;
			while (at < offset) {
				at += width(at);
				column++;
			}
			return { line, column };
		},
	};
}

function parsed(text: string): unknown[] {
	try {
		return parseStatements(text);
	} catch (error) {
		if (error instanceof SqlSyntaxError) {
			throw new SqlError(
				"syntax",
				error.message,
				error.line === undefined ? undefined : { line: error.line, column: error.column ?? 1 },
			);
		}
		throw error;
	}
}

/**
 * Every `:name` placeholder in the text, in order, and whether each is the
 * whole of an `IN (…)` list. `$name` and `?` are not variables: `$1` and `?`
 * stay refused, and `$current_url` is a column (`compile.ts`). A colon and a
 * name that is no variable's name, `:1`, is refused here.
 */
export function placeholdersIn(text: string): Placeholder[] {
	const at = positions(text);
	const found = new Map<number, Placeholder>();
	const lists = new Set<number>();
	const walk = (node: Json) => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (!isObj(node)) return;
		const one = placeholderOf(node);
		if (one) {
			if (!one.name.startsWith(":")) return;
			const name = one.name.slice(1);
			if (!VARIABLE_NAME.test(name)) {
				throw new SqlError(
					"refused",
					`\`${one.name}\` is not a variable's name: a name starts with a letter or \`_\`, then letters, digits and \`_\``,
					one.start,
				);
			}
			const from = at.offset(one.start);
			found.set(from, { name, ...one.start, list: false, from, to: at.offset(one.end) });
			return;
		}
		const among = isObj(node.In) && isObj(node.In.target) ? node.In.target.List : null;
		if (Array.isArray(among) && among.length === 1) {
			const only = placeholderOf(among[0] as Json);
			if (only) lists.add(at.offset(only.start));
		}
		for (const value of Object.values(node)) walk(value);
	};
	walk(parsed(text) as Json);
	return [...found.values()]
		.map((placeholder) => ({ ...placeholder, list: lists.has(placeholder.from) }))
		.sort((a, b) => a.from - b.from);
}

/** What a literal's value must parse back as. */
type Expected =
	| { kind: "string"; value: string }
	| { kind: "number"; text: string; negative: boolean }
	| { kind: "boolean"; value: boolean }
	| { kind: "null" }
	| { kind: "timestamp"; text: string };

/** One value's literal: its text, and where in it the token the parser reads as the value is. */
interface Piece {
	text: string;
	/** The value's own token, `'…'`, `5`, `TRUE`: where the parser's span for it falls. */
	core: { from: number; to: number };
	expected: Expected;
}

const refused = (message: string, at?: Position) => new SqlError("refused", message, at);

function stringPiece(value: string, label: string, at: Position): Piece {
	if (value.includes("\u0000"))
		throw refused(`the value of ${label} holds a NUL character, which SQL cannot`, at);
	if (value.length > MAX_STRING_LENGTH)
		throw refused(
			`the value of ${label} is ${value.length} characters: a string holds at most ${MAX_STRING_LENGTH}`,
			at,
		);
	const text = `'${value.replaceAll("'", "''")}'`;
	return {
		text,
		core: { from: 0, to: text.length },
		expected: { kind: "string", value },
	};
}

function piecesOf(value: SqlValue, label: string, at: Position): Piece[] {
	if (value === null)
		return [{ text: "NULL", core: { from: 0, to: 4 }, expected: { kind: "null" } }];
	if (typeof value === "boolean") {
		const text = value ? "TRUE" : "FALSE";
		return [{ text, core: { from: 0, to: text.length }, expected: { kind: "boolean", value } }];
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw refused(`the value of ${label} must be a finite number`, at);
		// -0 is 0; a negative number in brackets, so `x -:n` is not `x --5`, a comment.
		const digits = String(Math.abs(value));
		if (!/^(\d+(\.\d+)?)(e[+-]\d+)?$/.test(digits))
			throw refused(`the value of ${label} is not a number SQL can write`, at);
		if (value < 0) {
			return [
				{
					text: `(-${digits})`,
					core: { from: 2, to: 2 + digits.length },
					expected: { kind: "number", text: digits, negative: true },
				},
			];
		}
		return [
			{
				text: digits,
				core: { from: 0, to: digits.length },
				expected: { kind: "number", text: digits, negative: false },
			},
		];
	}
	if (value instanceof Date) {
		const literal = Number.isNaN(value.getTime()) ? "" : timestamp(value);
		const text = literal.slice("TIMESTAMP ".length);
		if (!/^'\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}'$/.test(text))
			throw refused(`the value of ${label} is not an instant SQL can write`, at);
		return [
			{
				text: literal,
				core: { from: "TIMESTAMP ".length, to: literal.length },
				expected: { kind: "timestamp", text: text.slice(1, -1) },
			},
		];
	}
	if (typeof value === "string") return [stringPiece(value, label, at)];
	if (Array.isArray(value)) {
		if (value.length === 0 || value.length > MAX_LIST_VALUES)
			throw refused(
				`the value of ${label} is a list of ${value.length}: a list holds 1 to ${MAX_LIST_VALUES} values`,
				at,
			);
		return value.map((one) => {
			if (typeof one !== "string")
				throw refused(`the value of ${label} is a list of strings, each one`, at);
			return stringPiece(one, label, at);
		});
	}
	throw refused(`the value of ${label} is not one SQL can write`, at);
}

/** The pieces as one literal: a list's separated by commas. */
function joined(pieces: Piece[]): { text: string; cores: Array<Piece & { start: number }> } {
	let text = "";
	const cores: Array<Piece & { start: number }> = [];
	for (const [i, piece] of pieces.entries()) {
		if (i > 0) text += ", ";
		cores.push({ ...piece, start: text.length });
		text += piece.text;
	}
	return { text, cores };
}

/** A literal's value node, as the parser serializes it, holding what was expected. */
function holds(node: Json, expected: Expected): boolean {
	if (expected.kind === "timestamp") {
		if (!isObj(node) || !isObj(node.TypedString)) return false;
		const { data_type, value } = node.TypedString;
		return (
			isObj(data_type) &&
			"Timestamp" in data_type &&
			isObj(value) &&
			isObj(value.value) &&
			value.value.SingleQuotedString === expected.text
		);
	}
	if (expected.kind === "number" && expected.negative) {
		if (!isObj(node) || !isObj(node.Nested) || !isObj(node.Nested.UnaryOp)) return false;
		const { op, expr } = node.Nested.UnaryOp;
		return op === "Minus" && holds(expr as Json, { ...expected, negative: false });
	}
	if (!isObj(node) || !isObj(node.Value)) return false;
	const value = node.Value.value;
	switch (expected.kind) {
		case "null":
			return value === "Null";
		case "boolean":
			return isObj(value) && value.Boolean === expected.value;
		case "string":
			return isObj(value) && value.SingleQuotedString === expected.value;
		case "number":
			return (
				isObj(value) &&
				Array.isArray(value.Number) &&
				value.Number[0] === expected.text &&
				value.Number[1] === false
			);
	}
}

/**
 * A literal parsed alone, as `SELECT <literal>`: it must be one query of a
 * `SELECT` reading nothing, its items exactly the values it was written from.
 */
function standsAlone(literal: string, pieces: Piece[]): boolean {
	let statements: unknown[];
	try {
		statements = parseStatements(`SELECT ${literal}`);
	} catch {
		return false;
	}
	if (statements.length !== 1) return false;
	const statement = statements[0];
	if (!isObj(statement) || !isObj(statement.Query)) return false;
	const query = statement.Query;
	if (query.with != null || query.order_by != null || query.limit_clause != null) return false;
	if (Array.isArray(query.pipe_operators) && query.pipe_operators.length > 0) return false;
	const select = isObj(query.body) ? query.body.Select : null;
	if (!isObj(select) || !Array.isArray(select.projection)) return false;
	if (Array.isArray(select.from) && select.from.length > 0) return false;
	if (select.selection != null || select.having != null) return false;
	return (
		select.projection.length === pieces.length &&
		select.projection.every((item, i) => {
			const expr = isObj(item) ? item.UnnamedExpr : null;
			return expr !== undefined && expr !== null && holds(expr, (pieces[i] as Piece).expected);
		})
	);
}

/**
 * Every literal value node in a parsed text, by where its token starts: a
 * value's own span, or a timestamp's string.
 */
function literalsIn(
	tree: Json,
	offset: (at: Position) => number,
): Map<number, { end: number; node: Json }> {
	const found = new Map<number, { end: number; node: Json }>();
	const spanOf = (span: Json) =>
		isObj(span) && isObj(span.start) && isObj(span.end)
			? {
					start: offset({ line: Number(span.start.line), column: Number(span.start.column) }),
					end: offset({ line: Number(span.end.line), column: Number(span.end.column) }),
				}
			: null;
	const walk = (node: Json) => {
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (!isObj(node)) return;
		if (isObj(node.Value)) {
			const span = spanOf(node.Value.span ?? null);
			if (span) found.set(span.start, { end: span.end, node });
		}
		if (isObj(node.TypedString) && isObj(node.TypedString.value)) {
			const span = spanOf(node.TypedString.value.span ?? null);
			if (span) found.set(span.start, { end: span.end, node });
		}
		for (const value of Object.values(node)) walk(value);
	};
	walk(tree);
	return found;
}

/**
 * The text with each placeholder's value spliced in as its literal. Every
 * placeholder needs a value, and every value its placeholder; a list goes
 * only as the whole of an `IN (…)`. Refused, with where, otherwise.
 */
export function bindVariables(text: string, values: Readonly<Record<string, SqlValue>>): Bound {
	const placeholders = placeholdersIn(text);
	const used = new Set(placeholders.map((placeholder) => placeholder.name));
	for (const name of Object.keys(values)) {
		if (!used.has(name))
			throw refused(`\`${name}\` has a value, but the query has no \`:${name}\``);
	}
	const edits: Array<{
		from: number;
		to: number;
		text: string;
		placeholder: Placeholder;
		cores: Array<Piece & { start: number }>;
	}> = [];
	for (const placeholder of placeholders) {
		const at = { line: placeholder.line, column: placeholder.column };
		if (!Object.hasOwn(values, placeholder.name))
			throw refused(`\`:${placeholder.name}\` has no value: give it one in \`variables\``, at);
		const value = values[placeholder.name] as SqlValue;
		if (Array.isArray(value) && !placeholder.list)
			throw refused(
				`\`:${placeholder.name}\` is a list: it goes alone inside \`IN (…)\`, as \`x IN (:${placeholder.name})\``,
				at,
			);
		const pieces = piecesOf(value, `\`:${placeholder.name}\``, at);
		const literal = joined(pieces);
		if (!standsAlone(literal.text, pieces))
			throw refused(`the value of \`:${placeholder.name}\` does not stand alone as a literal`, at);
		edits.push({
			from: placeholder.from,
			to: placeholder.to,
			text: ` ${literal.text} `,
			placeholder,
			cores: literal.cores,
		});
	}
	// Spliced from the first, each literal's place in the new text known as it goes.
	let out = "";
	let last = 0;
	const placed: Array<{ start: number; length: number; from: number; to: number }> = [];
	const cores: Array<{
		start: number;
		end: number;
		expected: Expected;
		name: string;
		at: Position;
	}> = [];
	for (const edit of edits) {
		out += text.slice(last, edit.from);
		const start = out.length;
		for (const core of edit.cores) {
			cores.push({
				start: start + 1 + core.start + core.core.from,
				end: start + 1 + core.start + core.core.to,
				expected: core.expected,
				name: edit.placeholder.name,
				at: { line: edit.placeholder.line, column: edit.placeholder.column },
			});
		}
		out += edit.text;
		placed.push({ start, length: edit.text.length, from: edit.from, to: edit.to });
		last = edit.to;
	}
	out += text.slice(last);
	if (edits.length > 0) {
		// Each literal found again where it was put, whole and as written.
		const spliced = positions(out);
		const literals = literalsIn(parsed(out) as Json, spliced.offset);
		for (const core of cores) {
			const found = literals.get(core.start);
			// A negative number's token is its digits: the minus and brackets are around it.
			const expected =
				core.expected.kind === "number" ? { ...core.expected, negative: false } : core.expected;
			if (!found || found.end !== core.end || !holds(found.node, expected)) {
				throw refused(
					`the value of \`:${core.name}\` does not stand alone where \`:${core.name}\` is`,
					core.at,
				);
			}
		}
	}
	const outAt = positions(out);
	const textAt = positions(text);
	return {
		text: out,
		written(at: Position): Position {
			const offset = outAt.offset(at);
			let delta = 0;
			for (const edit of placed) {
				if (offset < edit.start) break;
				if (offset < edit.start + edit.length) return textAt.position(edit.from);
				delta += edit.length - (edit.to - edit.from);
			}
			return textAt.position(offset - delta);
		},
	};
}

/**
 * A value's literal, as `bindVariables` writes one, parsed alone first: for
 * an expression a request builds around a value, an endpoint's filter on a
 * breakdown's `sql` expression. `label` names the value in a refusal.
 */
export function sqlLiteral(value: SqlValue, label: string): string {
	const pieces = piecesOf(value, label, { line: 1, column: 1 });
	const literal = joined(pieces);
	if (!standsAlone(literal.text, pieces))
		throw refused(`the value of ${label} does not stand alone as a literal`);
	return ` ${literal.text} `;
}
