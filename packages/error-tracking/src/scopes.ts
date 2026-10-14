/**
 * The functions of minified JavaScript, each with the name its surroundings
 * give it, as js-source-scopes 0.7.1 finds them (`swc.rs`, `scope_name.rs`,
 * `scope_index.rs`, `source.rs`; Apache-2.0, Copyright (c) Sentry), which
 * symbolic reads to name the function a frame was in. js-source-scopes
 * parses with SWC; here acorn parses, and each ESTree node stands for the SWC
 * node it is: a method's function spans its whole member, as SWC's does, an
 * object getter is one scope, not a getter and a function, and a constructor
 * is no scope of its own.
 *
 * SWC parses a module and carries on past strict mode's errors; acorn stops,
 * so a source that does not parse as a module is parsed again as a script.
 * Offsets are UTF-16 code units, which is what js-source-scopes' columns are.
 */

import { type Node, type Options, Parser, tokenizer, tokTypes as tt } from "acorn";

/** A part of a scope's name: text, and where it came from, if it was an identifier. */
export interface NameComponent {
	text: string;
	/** The identifier's offsets in the source: its name can be mapped. */
	start?: number;
	end?: number;
}

export interface Scope {
	start: number;
	end: number;
	/** Undefined for a function no name could be found for. */
	name?: NameComponent[];
}

/** The text of a scope's name. */
export const nameText = (name: readonly NameComponent[]) => name.map((c) => c.text).join("");

// ---------------------------------------------------------------------------
// Rust's formatting, which the names' literals are written in.

/** A string as Rust's `{:?}` writes it, quoted and escaped. */
export function rustDebugString(value: string): string {
	let out = '"';
	for (const c of value) {
		const code = c.codePointAt(0) as number;
		if (c === '"') out += '\\"';
		else if (c === "\\") out += "\\\\";
		else if (c === "\n") out += "\\n";
		else if (c === "\r") out += "\\r";
		else if (c === "\t") out += "\\t";
		else if (c === "\0") out += "\\0";
		else if (code < 0x20 || (code >= 0x7f && code < 0xa0) || (code >= 0xd800 && code < 0xe000)) {
			out += `\\u{${code.toString(16)}}`;
		} else out += c;
	}
	return `${out}"`;
}

/** A number as Rust's `{}` writes an `f64`: no exponent, ever. */
export function rustF64(value: number): string {
	if (value === Infinity) return "inf";
	if (value === -Infinity) return "-inf";
	if (Number.isNaN(value)) return "NaN";
	const text = String(value);
	const exp = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
	if (!exp) return text;
	const [, sign, head, tail = "", power] = exp as unknown as [
		string,
		string,
		string,
		string,
		string,
	];
	const digits = head + tail;
	const shift = Number(power);
	if (shift >= 0) {
		const point = 1 + shift;
		return (
			sign +
			(digits.length > point
				? `${digits.slice(0, point)}.${digits.slice(point)}`
				: digits + "0".repeat(point - digits.length))
		);
	}
	return `${sign}0.${"0".repeat(-shift - 1)}${digits}`;
}

// ---------------------------------------------------------------------------
// The SWC parents a name is inferred from: `AstParentNodeRef`, those
// `infer_name_from_ctx` reads, and those `visit_function` and
// `visit_class` look at.

type AnyNode = Node & Record<string, unknown>;

type PathEntry =
	| { kind: "Function" | "ArrowExpr" | "Constructor" | "ObjectLit" | "FnDecl" | "FnExpr" | "Other" }
	| { kind: "ClassExpr"; ident?: AnyNode }
	| { kind: "ClassDecl"; ident: AnyNode }
	| { kind: "MethodProp"; key: AnyNode; computed: boolean }
	| { kind: "KeyValueProp"; key: AnyNode; computed: boolean }
	| { kind: "ClassMethod"; key: AnyNode; computed: boolean; method: "method" | "get" | "set" }
	| { kind: "PrivateMethod"; key: AnyNode }
	| { kind: "VarDeclarator"; ident?: AnyNode }
	| { kind: "AssignExpr"; left: AnyNode };

const interp = (text: string): NameComponent => ({ text });
const ident = (node: AnyNode): NameComponent => ({
	text: node.name as string,
	start: node.start,
	end: node.end,
});

function literalText(node: AnyNode): string {
	const value = node.value;
	if (typeof node.bigint === "string") return `${BigInt(value as bigint).toString()}n`;
	if (node.regex) {
		const regex = node.regex as { pattern: string; flags: string };
		return `/${regex.pattern}/${regex.flags}`;
	}
	if (typeof value === "string") return rustDebugString(value);
	if (typeof value === "number") return rustF64(value);
	if (typeof value === "boolean") return String(value);
	return "null";
}

/** `prop_name_to_component`. */
function propName(key: AnyNode, computed: boolean): NameComponent {
	if (computed) return interp("<computed>");
	if (key.type === "Identifier") return ident(key);
	if (key.type === "Literal") {
		if (typeof key.bigint === "string") return interp(`<${BigInt(key.value as bigint)}n>`);
		if (typeof key.value === "string") return interp(`<${rustDebugString(key.value)}>`);
		if (typeof key.value === "number") return interp(`<${rustF64(key.value)}>`);
	}
	return interp("<computed>");
}

/** `push_computed_prop_name`. */
function pushComputed(expr: AnyNode, name: NameComponent[]) {
	if (expr.type === "Literal") name.unshift(interp(`[${literalText(expr)}]`));
	else if (expr.type === "Identifier") name.unshift(interp("["), ident(expr), interp("]"));
	else name.unshift(interp("[<computed>]"));
}

/** `infer_name_from_expr`: an identifier, `this`, or a member chain of them. */
function nameFromExpr(start: AnyNode): NameComponent[] | undefined {
	const name: NameComponent[] = [];
	let expr = start;
	for (;;) {
		if (expr.type === "Identifier") {
			name.unshift(ident(expr));
			return name;
		}
		if (expr.type === "ThisExpression") {
			name.unshift(interp("this"));
			return name;
		}
		if (expr.type !== "MemberExpression") return undefined;
		const property = expr.property as AnyNode;
		if (expr.computed) pushComputed(property, name);
		else if (property.type === "Identifier") name.unshift(interp("."), ident(property));
		expr = expr.object as AnyNode;
	}
}

function prefixAccessor(kind: "method" | "get" | "set", name: NameComponent[]) {
	if (kind === "get") name.unshift(interp("get "));
	else if (kind === "set") name.unshift(interp("set "));
}

/** `infer_name_from_ctx`: a name from the parents, nearest first. */
function inferName(path: readonly PathEntry[]): NameComponent[] {
	let name: NameComponent[] = [];
	let kind: "method" | "get" | "set" = "method";
	let inObjectLit = false;
	const pushSep = () => {
		if (name.length > 0) name.unshift(interp("."));
	};
	for (let i = path.length - 1; i >= 0; i--) {
		const parent = path[i] as PathEntry;
		switch (parent.kind) {
			case "Function":
			case "ArrowExpr":
			case "Constructor":
				if (inObjectLit && name.length > 0) name.unshift(interp("<object>."));
				prefixAccessor(kind, name);
				return name;
			case "ClassExpr":
				if (parent.ident) {
					pushSep();
					name.unshift(ident(parent.ident));
				}
				break;
			case "ClassDecl":
				pushSep();
				name.unshift(ident(parent.ident));
				prefixAccessor(kind, name);
				return name;
			case "MethodProp":
				pushSep();
				name.unshift(propName(parent.key, parent.computed));
				break;
			case "KeyValueProp":
				if (!parent.computed && parent.key.type === "Identifier") {
					pushSep();
					name.unshift(ident(parent.key));
				}
				break;
			case "ClassMethod":
				name.unshift(propName(parent.key, parent.computed));
				kind = parent.method;
				break;
			case "PrivateMethod":
				name.unshift(interp("#"), ident(parent.key));
				break;
			case "VarDeclarator":
				if (parent.ident) {
					pushSep();
					name.unshift(ident(parent.ident));
					prefixAccessor(kind, name);
					return name;
				}
				break;
			case "AssignExpr": {
				const left = parent.left;
				if (left.type === "Identifier") {
					pushSep();
					name.unshift(ident(left));
					prefixAccessor(kind, name);
					return name;
				}
				if (left.type === "MemberExpression") {
					const exprName = nameFromExpr(left.object as AnyNode);
					if (exprName) {
						const property = left.property as AnyNode;
						if (!left.computed && property.type === "Identifier") {
							name.unshift(ident(property));
							pushSep();
						}
						if (left.computed) pushComputed(property, name);
						name = [...exprName, ...name];
						prefixAccessor(kind, name);
						return name;
					}
				}
				break;
			}
			case "ObjectLit":
				inObjectLit = true;
				break;
			default:
				break;
		}
	}
	if (inObjectLit && name.length > 0) name.unshift(interp("<object>."));
	prefixAccessor(kind, name);
	return name;
}

/** `name_from_ident_or_ctx`: the inferred name, its last part the node's own identifier. */
function nameWithIdent(own: AnyNode | undefined, path: readonly PathEntry[]): NameComponent[] {
	const name = inferName(path);
	if (own) {
		name.pop();
		name.push(ident(own));
	}
	return name;
}

// ---------------------------------------------------------------------------
// The walk.

interface Visit {
	node: AnyNode;
	parent: AnyNode | undefined;
	/** How many path entries to drop once the node's children are done; -1 to visit it. */
	pushed: number;
}

const SKIPPED = new Set(["type", "start", "end", "loc", "range", "raw", "regex", "bigint"]);

/** A node's children, in source order; a shorthand property's key, which is its value, once. */
function children(node: AnyNode): AnyNode[] {
	const out: AnyNode[] = [];
	const add = (item: unknown) => {
		if (item && typeof (item as AnyNode).type === "string") out.push(item as AnyNode);
	};
	for (const key in node) {
		if (SKIPPED.has(key)) continue;
		const value = node[key];
		if (key === "value" && value === node.key) continue;
		if (Array.isArray(value)) for (const item of value) add(item);
		else add(value);
	}
	let sorted = true;
	for (let i = 1; i < out.length && sorted; i++) {
		sorted = (out[i] as AnyNode).start >= (out[i - 1] as AnyNode).start;
	}
	return sorted ? out : out.sort((a, b) => a.start - b.start);
}

const optionsFor = (sourceType: "module" | "script"): Options => ({
	ecmaVersion: "latest",
	sourceType,
	preserveParens: true,
	allowHashBang: true,
	allowReturnOutsideFunction: sourceType === "script",
	allowAwaitOutsideFunction: true,
});

/** What of acorn's parser `parseTopLevel` uses, to parse a statement at a time. */
interface StatementParser {
	type: unknown;
	nextToken(): void;
	parseStatement(context: null, topLevel: boolean, exports: Record<string, unknown>): AnyNode;
}

/**
 * The longest stretch between two semicolons outside any bracket: no
 * top-level statement is longer. Tokenized, not parsed, so it takes no memory.
 */
function longestStatement(src: string, sourceType: "module" | "script"): number {
	let depth = 0;
	let last = 0;
	let longest = 0;
	for (const token of tokenizer(src, optionsFor(sourceType))) {
		const type = token.type;
		if (
			type === tt.parenL ||
			type === tt.bracketL ||
			type === tt.braceL ||
			type === tt.dollarBraceL
		) {
			depth++;
		} else if (type === tt.parenR || type === tt.bracketR || type === tt.braceR) {
			depth--;
		} else if (type === tt.semi && depth === 0) {
			longest = Math.max(longest, token.end - last);
			last = token.end;
		}
	}
	return Math.max(longest, src.length - last);
}

/**
 * The most source one statement may span for its functions to be found. A
 * syntax tree takes about 30 times its source in memory, and a Worker has
 * 128 MB: statements are parsed and walked one at a time, and a source with
 * a longer one is not parsed at all.
 */
export const MAX_STATEMENT = 1_500_000;

/**
 * Each function scope in `src`, with its name: `extract_scope_names`.
 * Undefined where the source does not parse, as symbolic then reads the map
 * alone, and where a statement is too long to parse here.
 */
export function extractScopes(src: string): Scope[] | undefined {
	for (const sourceType of ["module", "script"] as const) {
		try {
			if (src.length > MAX_STATEMENT && longestStatement(src, sourceType) > MAX_STATEMENT) {
				return undefined;
			}
			const Statements = Parser as unknown as new (
				options: Options,
				input: string,
			) => StatementParser;
			const parser = new Statements(optionsFor(sourceType), src);
			parser.nextToken();
			const exports: Record<string, unknown> = Object.create(null);
			const scopes: Scope[] = [];
			while (parser.type !== tt.eof) {
				walkScopes(parser.parseStatement(null, true, exports), PROGRAM, scopes);
			}
			return scopes;
		} catch {
			// The next goal, or none.
		}
	}
	return undefined;
}

const PROGRAM = { type: "Program", start: 0, end: 0 } as AnyNode;

/** The scopes of one statement, in source order, into `scopes`. */
function walkScopes(root: AnyNode, rootParent: AnyNode, scopes: Scope[]) {
	const path: PathEntry[] = [];
	const add = (start: number, end: number, name: NameComponent[]) =>
		scopes.push({ start, end, ...(name.length > 0 ? { name } : {}) });

	const stack: Visit[] = [{ node: root, parent: rootParent, pushed: -1 }];
	while (stack.length > 0) {
		const visit = stack.pop() as Visit;
		if (visit.pushed >= 0) {
			path.length -= visit.pushed;
			continue;
		}
		const { node, parent } = visit;
		const entries: PathEntry[] = [];
		switch (node.type) {
			case "FunctionDeclaration":
			case "FunctionExpression": {
				const valueOf = (kind: string) =>
					parent?.type === kind && (parent as AnyNode).value === node;
				if (valueOf("Property") && (parent as AnyNode).kind !== "init") break;
				if (valueOf("Property") && (parent as AnyNode).method === true) {
					// An object literal's method: its scope spans the member.
					const property = parent as AnyNode;
					add(property.start, property.end, inferName(path));
					entries.push({ kind: "Function" });
					break;
				}
				if (valueOf("MethodDefinition")) {
					const method = parent as AnyNode;
					if (method.kind === "constructor") break;
					add(method.start, method.end, inferName(path));
					entries.push({ kind: "Function" });
					break;
				}
				const id = (node.id ?? undefined) as AnyNode | undefined;
				const declared =
					node.type === "FunctionDeclaration" && id && parent?.type !== "ExportDefaultDeclaration";
				const wrapper: PathEntry = { kind: declared ? "FnDecl" : "FnExpr" };
				add(node.start, node.end, nameWithIdent(id, [...path, wrapper]));
				entries.push(wrapper, { kind: "Function" });
				break;
			}
			case "ArrowFunctionExpression":
				add(node.start, node.end, inferName(path));
				entries.push({ kind: "ArrowExpr" });
				break;
			case "ClassDeclaration":
			case "ClassExpression": {
				const id = (node.id ?? undefined) as AnyNode | undefined;
				const wrapper: PathEntry =
					node.type === "ClassDeclaration" && id && parent?.type !== "ExportDefaultDeclaration"
						? { kind: "ClassDecl", ident: id }
						: { kind: "ClassExpr", ...(id ? { ident: id } : {}) };
				const name = nameWithIdent(id, [...path, wrapper]);
				if (name.length > 0) name.unshift(interp("new "));
				add(node.start, node.end, name);
				entries.push(wrapper);
				break;
			}
			case "MethodDefinition": {
				const key = node.key as AnyNode;
				const kind = node.kind as string;
				entries.push(
					kind === "constructor"
						? { kind: "Constructor" }
						: key.type === "PrivateIdentifier"
							? { kind: "PrivateMethod", key }
							: {
									kind: "ClassMethod",
									key,
									computed: node.computed === true,
									method: kind === "get" || kind === "set" ? kind : "method",
								},
				);
				break;
			}
			case "Property": {
				if (parent?.type !== "ObjectExpression") break;
				const key = node.key as AnyNode;
				const computed = node.computed === true;
				if (node.kind === "get" || node.kind === "set") {
					// `visit_getter_prop` and `visit_setter_prop`.
					const name = inferName(path);
					if (name.length > 0) name.push(interp("."));
					name.push(propName(key, computed));
					name.unshift(interp(node.kind === "get" ? "get " : "set "));
					add(node.start, node.end, name);
					entries.push({ kind: "Other" });
				} else if (node.method === true) {
					entries.push({ kind: "MethodProp", key, computed });
				} else if (node.shorthand !== true) {
					entries.push({ kind: "KeyValueProp", key, computed });
				}
				break;
			}
			case "ObjectExpression":
				entries.push({ kind: "ObjectLit" });
				break;
			case "VariableDeclarator": {
				const id = node.id as AnyNode;
				entries.push({ kind: "VarDeclarator", ...(id.type === "Identifier" ? { ident: id } : {}) });
				break;
			}
			case "AssignmentExpression":
				entries.push({ kind: "AssignExpr", left: node.left as AnyNode });
				break;
			default:
				break;
		}
		path.push(...entries);
		stack.push({ node, parent, pushed: entries.length });
		const kids = children(node);
		for (let i = kids.length - 1; i >= 0; i--) {
			stack.push({ node: kids[i] as AnyNode, parent: node, pushed: -1 });
		}
	}
}

// ---------------------------------------------------------------------------
// `ScopeIndex`: which scope each offset is in.

/** The global scope: `GLOBAL_SCOPE_SENTINEL`. */
export const GLOBAL = -1;
/** A function without a name: `ANONYMOUS_SCOPE_SENTINEL`. */
export const ANONYMOUS = -2;

export class ScopeNestingError extends Error {
	override readonly name = "ScopeNestingError";
}

/**
 * The start of each scope and of what follows its end, with the scope then
 * current: an index into `names`, `GLOBAL` or `ANONYMOUS`. Refused unless the
 * scopes nest.
 */
export function scopeIndex(scopes: ReadonlyArray<{ start: number; end: number; name?: string }>): {
	names: string[];
	ranges: Array<{ offset: number; scope: number }>;
} {
	const names: string[] = [];
	const nameIds = new Map<string, number>();
	const ranges: Array<{ offset: number; scope: number }> = [];
	const sorted = scopes
		.map((scope, i) => ({ scope, i }))
		.sort((a, b) => a.scope.start - b.scope.start || a.i - b.i)
		.map(({ scope }) => scope);
	if (sorted.length > 0 && (sorted[0] as { start: number }).start !== 0) {
		ranges.push({ offset: 0, scope: GLOBAL });
	}
	const stack: Array<{ start: number; end: number; scope: number }> = [];
	const parentOf = () =>
		stack.length > 0 ? (stack[stack.length - 1] as { scope: number }).scope : GLOBAL;
	for (const { start, end, name } of sorted) {
		// `unwind_scope_stack`.
		while (stack.length > 0) {
			const last = stack.pop() as { start: number; end: number; scope: number };
			if (last.end <= start) {
				ranges.push({ offset: last.end, scope: parentOf() });
			} else if (last.end < end) {
				throw new ScopeNestingError("source could not be converted to source context");
			} else {
				stack.push(last);
				break;
			}
		}
		let id = ANONYMOUS;
		if (name !== undefined) {
			id = nameIds.get(name) ?? names.length;
			if (id === names.length) {
				nameIds.set(name, id);
				names.push(name);
			}
		}
		ranges.push({ offset: start, scope: id });
		if (stack.length > 0 && (stack[stack.length - 1] as { end: number }).end === end) stack.pop();
		stack.push({ start, end, scope: id });
	}
	while (stack.length > 0) {
		const last = stack.pop() as { end: number };
		ranges.push({ offset: last.end, scope: parentOf() });
	}
	return { names, ranges };
}

/** The scope an offset is in: `ScopeIndex::lookup`, the last range starting at or before it. */
export function lookupScope(
	index: { names: readonly string[]; ranges: ReadonlyArray<{ offset: number; scope: number }> },
	offset: number,
): { kind: "named"; name: string } | { kind: "anonymous" } | { kind: "unknown" } {
	let lo = 0;
	let hi = index.ranges.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if ((index.ranges[mid] as { offset: number }).offset <= offset) lo = mid + 1;
		else hi = mid;
	}
	const range = index.ranges[Math.max(0, lo - 1)];
	if (!range || range.scope === GLOBAL) return { kind: "unknown" };
	if (range.scope === ANONYMOUS) return { kind: "anonymous" };
	const name = index.names[range.scope];
	return name === undefined ? { kind: "unknown" } : { kind: "named", name };
}

// ---------------------------------------------------------------------------
// `SourceContext`: offsets to lines and UTF-16 columns, lines ending at `\n`.

export class SourceLines {
	readonly src: string;
	private readonly starts: number[] = [0];

	constructor(src: string) {
		this.src = src;
		for (let i = src.indexOf("\n"); i !== -1; i = src.indexOf("\n", i + 1)) this.starts.push(i + 1);
	}

	/** An offset's line and column; undefined at or past the end. */
	position(offset: number): { line: number; column: number } | undefined {
		if (offset < 0 || offset >= this.src.length) return undefined;
		let lo = 0;
		let hi = this.starts.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if ((this.starts[mid] as number) <= offset) lo = mid + 1;
			else hi = mid;
		}
		const line = lo - 1;
		return { line, column: offset - (this.starts[line] as number) };
	}
}
