/**
 * The Hog bytecode compiler: PostHog's `posthog/hogql/compiler/bytecode.py`
 * in TypeScript, emitting the bytecode its VM (`../vm`) runs. Each `visit*`
 * method is the Python visitor of the same name, kept in step with it down
 * to the order it visits children, since upvalue resolution has side effects
 * that number the closures' captures.
 *
 * Its "ast" mode is not here: `sql(…)`, `(select …)` and HogQLX tags, which
 * build HogQL syntax trees for queries, are refused.
 */

import { Operation as op } from "../vm/operation.ts";
import { BYTECODE_STL } from "../vm/stl/bytecode.ts";
import { ASYNC_STL, STL } from "../vm/stl/stl.ts";
import type {
	Block,
	CompareOp,
	Constant,
	Expr,
	Field,
	Node,
	ReturnStatement,
	Statement,
} from "./ast.ts";
import { HogCompileError } from "./errors.ts";
import { parseExpr, parseProgram } from "./parser.ts";

export const HOGQL_BYTECODE_IDENTIFIER = "_H";
export const HOGQL_BYTECODE_VERSION = 1;

/** A compiled program: opcodes and their operands, as PostHog's JSON. */
export type Bytecode = unknown[];

const COMPARE_OPERATIONS: Record<CompareOp, number> = {
	"==": op.EQ,
	"!=": op.NOT_EQ,
	">": op.GT,
	">=": op.GT_EQ,
	"<": op.LT,
	"<=": op.LT_EQ,
	like: op.LIKE,
	ilike: op.ILIKE,
	"not like": op.NOT_LIKE,
	"not ilike": op.NOT_ILIKE,
	in: op.IN,
	"not in": op.NOT_IN,
	"in cohort": op.IN_COHORT,
	"not in cohort": op.NOT_IN_COHORT,
	"=~": op.REGEX,
	"!~": op.NOT_REGEX,
	"=~*": op.IREGEX,
	"!~*": op.NOT_IREGEX,
};

const ARITHMETIC_OPERATIONS = {
	"+": op.PLUS,
	"-": op.MINUS,
	"*": op.MULTIPLY,
	"/": op.DIVIDE,
	"%": op.MOD,
} as const;

const STATEMENTS = new Set<Node["node"]>([
	"Program",
	"Block",
	"ExprStatement",
	"VariableDeclaration",
	"VariableAssignment",
	"IfStatement",
	"WhileStatement",
	"ForStatement",
	"ForInStatement",
	"Function",
	"ReturnStatement",
	"ThrowStatement",
	"TryCatchStatement",
]);

/** The Python visitor method each node dispatches to, for its "no method" error. */
const VISIT_NAMES: Partial<Record<Node["node"], string>> = {
	Alias: "visit_alias",
	NamedArgument: "visit_named_argument",
	ArraySlice: "visit_array_slice",
	IsDistinctFrom: "visit_is_distinct_from",
	PositionalRef: "visit_positional_ref",
};

export interface Local {
	name: string;
	depth: number;
	isCaptured: boolean;
	/** False between declaring a variable and compiling its initializer. */
	initialized: boolean;
}

interface UpValue {
	index: number;
	isLocal: boolean;
}

export interface CompileNotice {
	message: string;
	start?: number;
	end?: number;
}

/**
 * What the compiler is told about its runtime, PostHog's `HogQLContext` for
 * bytecode: the globals it will be given, the functions it declares (with
 * arities: a caller that declares them gets their calls checked here), and
 * what compiling found. An unknown function is an error recorded here, not
 * thrown: the call still compiles and fails when it runs.
 */
export class HogContext {
	warnings: CompileNotice[] = [];
	notices: CompileNotice[] = [];
	errors: CompileNotice[] = [];

	readonly options: {
		globals?: Record<string, unknown>;
		allowedFunctions?: Record<string, [number, number | null]>;
	};

	constructor(
		options: {
			globals?: Record<string, unknown>;
			allowedFunctions?: Record<string, [number, number | null]>;
		} = {},
	) {
		this.options = options;
	}

	get globals(): Record<string, unknown> | undefined {
		return this.options.globals;
	}

	get allowedFunctions(): Record<string, [number, number | null]> | undefined {
		return this.options.allowedFunctions;
	}

	addNotice(node: Node, message: string): void {
		this.notices.push({ message, start: node.start, end: node.end });
	}

	addWarning(node: Node, message: string): void {
		this.warnings.push({ message, start: node.start, end: node.end });
	}

	addError(node: Node, message: string): void {
		this.errors.push({ message, start: node.start, end: node.end });
	}
}

export interface CompileOptions {
	/** Functions the runtime supplies beyond Hog's standard library, e.g. `fetch`. */
	supportedFunctions?: Iterable<string>;
	/** A function body's parameters: compiles without the bytecode header. */
	args?: string[];
	context?: HogContext;
	/** A REPL keeps its top-level locals on the stack between inputs. */
	inRepl?: boolean;
	/** A REPL's locals from the inputs before this one. */
	locals?: Local[];
	/** Compile `in cohort` to `inCohort(…)` calls rather than refusing it. */
	cohortMembershipSupported?: boolean;
	/** `<`, `<=`, `>`, `>=` against null are false rather than compared. */
	nullSafeComparisons?: boolean;
}

export interface CompiledBytecode {
	bytecode: Bytecode;
	locals: Local[];
}

/** Compiles a program, statement or expression (PostHog's `create_bytecode`). */
export function createBytecode(node: Node, options: CompileOptions = {}): CompiledBytecode {
	const bytecode: Bytecode = [];
	if (options.args === undefined) bytecode.push(HOGQL_BYTECODE_IDENTIFIER, HOGQL_BYTECODE_VERSION);
	const compiler = new BytecodeCompiler({
		supportedFunctions: new Set(options.supportedFunctions ?? []),
		args: options.args,
		context: options.context ?? new HogContext(),
		enclosing: null,
		inRepl: options.inRepl ?? false,
		locals: options.locals,
		cohortMembershipSupported: options.cohortMembershipSupported ?? false,
		nullSafeComparisons: options.nullSafeComparisons ?? false,
	});
	bytecode.push(...compiler.visit(node));
	return { bytecode, locals: compiler.locals };
}

/** A program's bytecode: what PostHog's `bin/hoge` writes for a `.hog` file. */
export function compileHog(source: string, options: CompileOptions = {}): Bytecode {
	return createBytecode(parseProgram(source), options).bytecode;
}

/** One expression's bytecode (PostHog's `to_bytecode`). */
export function toBytecode(expression: string): Bytecode {
	return createBytecode(parseExpr(expression)).bytecode;
}

interface CompilerSetup {
	supportedFunctions: Set<string>;
	args?: string[];
	context: HogContext;
	enclosing: BytecodeCompiler | null;
	inRepl: boolean;
	locals?: Local[];
	cohortMembershipSupported: boolean;
	nullSafeComparisons: boolean;
}

const isStdlib = (name: string) =>
	Object.hasOwn(STL, name) || Object.hasOwn(ASYNC_STL, name) || Object.hasOwn(BYTECODE_STL, name);

class BytecodeCompiler {
	readonly locals: Local[];
	readonly upvalues: UpValue[] = [];
	private scopeDepth = 0;
	private readonly supportedFunctions: Set<string>;
	private readonly context: HogContext;
	private readonly enclosing: BytecodeCompiler | null;
	private readonly inRepl: boolean;
	private readonly cohortMembershipSupported: boolean;
	private nullSafeComparisons: boolean;

	constructor(setup: CompilerSetup) {
		this.supportedFunctions = setup.supportedFunctions;
		this.context = setup.context;
		this.enclosing = setup.enclosing;
		this.inRepl = setup.inRepl;
		this.locals = setup.locals ?? [];
		this.cohortMembershipSupported = setup.cohortMembershipSupported;
		this.nullSafeComparisons = setup.nullSafeComparisons;
		for (const arg of setup.args ?? []) this.declareLocal(arg);
	}

	private startScope(): void {
		this.scopeDepth++;
	}

	private endScope(): Bytecode {
		this.scopeDepth--;
		if (this.inRepl && this.scopeDepth === 0) return [];
		const response: Bytecode = [];
		for (let i = this.locals.length - 1; i >= 0; i--) {
			const local = this.locals[i] as Local;
			if (local.depth <= this.scopeDepth) break;
			this.locals.pop();
			response.push(local.isCaptured ? op.CLOSE_UPVALUE : op.POP);
		}
		return response;
	}

	private declareLocal(name: string, initialized = true): number {
		for (let i = this.locals.length - 1; i >= 0; i--) {
			const local = this.locals[i] as Local;
			if (local.depth < this.scopeDepth) break;
			if (local.name === name)
				throw new HogCompileError(`Variable \`${name}\` already declared in this scope`);
		}
		this.locals.push({ name, depth: this.scopeDepth, isCaptured: false, initialized });
		return this.locals.length - 1;
	}

	/**
	 * A name inside a variable's own initializer resolves to the variable,
	 * whose slot holds no value yet (`let output := lower(output)`).
	 */
	private rejectUninitialized(local: Local): void {
		if (!local.initialized) {
			throw new HogCompileError(
				`Variable \`${local.name}\` cannot be used inside its own declaration. Rename the new variable.`,
			);
		}
	}

	private declareIifeLocal(): number {
		this.locals.push({ name: "", depth: this.scopeDepth, isCaptured: false, initialized: true });
		return this.locals.length - 1;
	}

	private addUpvalue(index: number, isLocal: boolean): number {
		const found = this.upvalues.findIndex((u) => u.index === index && u.isLocal === isLocal);
		if (found !== -1) return found;
		this.upvalues.push({ index, isLocal });
		return this.upvalues.length - 1;
	}

	private resolveUpvalue(name: string): number {
		if (this.enclosing === null) return -1;
		const locals = this.enclosing.locals;
		for (let i = locals.length - 1; i >= 0; i--) {
			const local = locals[i] as Local;
			if (local.name === name) {
				this.rejectUninitialized(local);
				local.isCaptured = true;
				return this.addUpvalue(i, true);
			}
		}
		const upvalue = this.enclosing.resolveUpvalue(name);
		if (upvalue !== -1) return this.addUpvalue(upvalue, false);
		return -1;
	}

	private findLocal(name: string): number {
		for (let i = this.locals.length - 1; i >= 0; i--) {
			if ((this.locals[i] as Local).name === name) return i;
		}
		return -1;
	}

	visit(node: Node | null): Bytecode {
		if (node === null) return [];
		try {
			return this.dispatch(node);
		} catch (error) {
			if (
				error instanceof HogCompileError &&
				(error.start === undefined || error.end === undefined)
			) {
				error.start = node.start;
				error.end = node.end;
			}
			throw error;
		}
	}

	private dispatch(node: Node): Bytecode {
		switch (node.node) {
			case "And":
			case "Or": {
				const response = node.exprs.flatMap((expr) => this.visit(expr));
				return [...response, node.node === "And" ? op.AND : op.OR, node.exprs.length];
			}
			case "Not":
				return [...this.visit(node.expr), op.NOT];
			case "CompareOperation":
				return this.visitCompareOperation(node);
			case "BetweenExpr":
				return this.visitBetween(node);
			case "ArithmeticOperation":
				return [
					...this.visit(node.right),
					...this.visit(node.left),
					ARITHMETIC_OPERATIONS[node.op],
				];
			case "Field":
				return this.visitField(node);
			case "TupleAccess":
				return [
					...this.visit(node.tuple),
					op.INTEGER,
					node.index,
					node.nullish ? op.GET_PROPERTY_NULLISH : op.GET_PROPERTY,
				];
			case "ArrayAccess": {
				const property = node.property;
				if (
					property.node === "Constant" &&
					!property.float &&
					(property.value === 0 || property.value === false)
				) {
					throw new HogCompileError("Array access starts from 1");
				}
				return [
					...this.visit(node.array),
					...this.visit(property),
					node.nullish ? op.GET_PROPERTY_NULLISH : op.GET_PROPERTY,
				];
			}
			case "Constant":
				return this.visitConstant(node);
			case "Call":
				return this.visitCall(node);
			case "ExprCall":
				return this.visitExprCall(node);
			case "Program":
			case "Block": {
				this.startScope();
				const response = node.declarations.flatMap((declaration) => this.visit(declaration));
				return [...response, ...this.endScope()];
			}
			case "ExprStatement": {
				if (node.expr === null) return [];
				if (node.expr.node === "CompareOperation" && node.expr.op === "==") {
					this.context.addWarning(node, "You must use ':=' for assignment instead of '='.");
				}
				return [...this.visit(node.expr), op.POP];
			}
			case "TypeCast":
				if (node.node === "TypeCast") {
					throw new HogCompileError(
						"Type casts are not supported in Hog. Use a conversion function such as toInt instead.",
					);
				}
				throw new HogCompileError(
					"try_cast is not supported in Hog. Use a conversion function such as toInt instead.",
				);
			case "TryCast":
				throw new HogCompileError(
					"try_cast is not supported in Hog. Use a conversion function such as toInt instead.",
				);
			case "ReturnStatement":
				return [...(node.expr ? this.visit(node.expr) : [op.NULL]), op.RETURN];
			case "ThrowStatement":
				return [...this.visit(node.expr), op.THROW];
			case "TryCatchStatement":
				return this.visitTryCatch(node);
			case "IfStatement": {
				const expr = this.visit(node.expr);
				const then = this.visit(node.then);
				const otherwise = node.else_ ? this.visit(node.else_) : null;
				const response = [...expr, op.JUMP_IF_FALSE, then.length + (otherwise ? 2 : 0), ...then];
				if (otherwise) response.push(op.JUMP, otherwise.length, ...otherwise);
				return response;
			}
			case "WhileStatement": {
				const expr = this.visit(node.expr);
				const body = this.visit(node.body);
				const response = [...expr, op.JUMP_IF_FALSE, body.length + 2, ...body];
				response.push(op.JUMP, -response.length - 2);
				return response;
			}
			case "ForStatement":
				return this.visitFor(node);
			case "ForInStatement":
				return this.visitForIn(node);
			case "VariableDeclaration": {
				const index = this.declareLocal(node.name, node.expr?.node === "Lambda");
				const response = node.expr ? this.visit(node.expr) : [op.NULL];
				(this.locals[index] as Local).initialized = true;
				return response;
			}
			case "VariableAssignment":
				return this.visitVariableAssignment(node.left, node.right);
			case "Function":
				return this.visitFunction(node.name, node.params, node.body);
			case "Lambda":
				return this.visitLambda(node.args, node.expr);
			case "Dict": {
				const response = node.items.flatMap(([key, value]) => [
					...this.visit(key),
					...this.visit(value),
				]);
				return [...response, op.DICT, node.items.length];
			}
			case "Array":
			case "Tuple": {
				const response = node.exprs.flatMap((expr) => this.visit(expr));
				return [...response, node.node === "Array" ? op.ARRAY : op.TUPLE, node.exprs.length];
			}
			case "Placeholder":
				throw new HogCompileError("Placeholders are not allowed in this context");
			default:
				throw new HogCompileError(
					`BytecodeCompiler has no method ${VISIT_NAMES[node.node] ?? node.node}`,
				);
		}
	}

	private visitConstant(node: Constant): Bytecode {
		const value = node.value;
		if (value === true) return [op.TRUE];
		if (value === false) return [op.FALSE];
		if (value === null) return [op.NULL];
		if (typeof value === "number") {
			return node.float || !Number.isInteger(value) ? [op.FLOAT, value] : [op.INTEGER, value];
		}
		return [op.STRING, value];
	}

	private visitCompareOperation(node: Extract<Expr, { node: "CompareOperation" }>): Bytecode {
		const operation = COMPARE_OPERATIONS[node.op];
		if (operation === op.IN_COHORT || operation === op.NOT_IN_COHORT) {
			if (this.cohortMembershipSupported) {
				return this.visit({
					node: "Call",
					name: operation === op.IN_COHORT ? "inCohort" : "notInCohort",
					args: [node.right],
				});
			}
			let cohortName = "";
			if (node.right.node === "Constant") {
				const value = node.right.value;
				cohortName =
					typeof value === "number" && Number.isInteger(value) && !node.right.float
						? ` (cohort id=${value})`
						: ` (cohort: ${pythonStr(value)})`;
			}
			throw new HogCompileError(
				`Can't use cohorts in real-time filters. Please inline the relevant expressions${cohortName}.`,
			);
		}
		if (
			this.nullSafeComparisons &&
			(operation === op.GT ||
				operation === op.GT_EQ ||
				operation === op.LT ||
				operation === op.LT_EQ)
		) {
			// if(isNull(left) or isNull(right), false, left <op> right)
			const wrapped: Expr = {
				node: "Call",
				name: "if",
				args: [
					{
						node: "Or",
						exprs: [
							{ node: "Call", name: "isNull", args: [node.left] },
							{ node: "Call", name: "isNull", args: [node.right] },
						],
					},
					{ node: "Constant", value: false },
					node,
				],
			};
			this.nullSafeComparisons = false;
			try {
				return this.visit(wrapped);
			} finally {
				this.nullSafeComparisons = true;
			}
		}
		return [...this.visit(node.right), ...this.visit(node.left), operation];
	}

	private visitBetween(node: Extract<Expr, { node: "BetweenExpr" }>): Bytecode {
		const response: Bytecode = [];
		const result = this.declareIifeLocal();
		response.push(op.NULL);
		this.startScope();
		const expr = this.declareLocal("__expr__");
		response.push(...this.visit(node.expr));
		const low = this.declareLocal("__low__");
		response.push(...this.visit(node.low));
		const high = this.declareLocal("__high__");
		response.push(...this.visit(node.high));
		const nullCheck = [
			op.GET_LOCAL,
			low,
			op.NULL,
			op.NOT_EQ,
			op.GET_LOCAL,
			high,
			op.NULL,
			op.NOT_EQ,
			op.GET_LOCAL,
			expr,
			op.NULL,
			op.NOT_EQ,
			op.AND,
			3,
		];
		// negated: expr < low OR expr > high; else expr >= low AND expr <= high
		const between = [
			op.GET_LOCAL,
			low,
			op.GET_LOCAL,
			expr,
			node.negated ? op.LT : op.GT_EQ,
			op.GET_LOCAL,
			high,
			op.GET_LOCAL,
			expr,
			node.negated ? op.GT : op.LT_EQ,
			node.negated ? op.OR : op.AND,
			2,
		];
		response.push(
			...nullCheck,
			op.JUMP_IF_FALSE,
			between.length + 2,
			...between,
			op.JUMP,
			1,
			op.FALSE,
			op.SET_LOCAL,
			result,
		);
		response.push(...this.endScope());
		this.locals.pop();
		return response;
	}

	private visitField(node: Field): Bytecode {
		const head = node.chain[0] as string | number;
		let ops: Bytecode = [];
		const index = this.findLocal(String(head));
		if (index !== -1) {
			this.rejectUninitialized(this.locals[index] as Local);
			ops = [op.GET_LOCAL, index];
		} else {
			const upvalue = this.resolveUpvalue(String(head));
			if (upvalue !== -1) ops = [op.GET_UPVALUE, upvalue];
		}
		if (ops.length > 0) {
			for (const element of node.chain.slice(1)) {
				ops.push(typeof element === "number" ? op.INTEGER : op.STRING, element, op.GET_PROPERTY);
			}
			return ops;
		}
		// Neither a local nor an upvalue: a global.
		const chain: Bytecode = [];
		for (const element of [...node.chain].reverse()) chain.push(op.STRING, element);
		const globals = this.context.globals;
		if (globals && Object.hasOwn(globals, String(head))) {
			this.context.addNotice(node, `Global variable: ${String(head)}`);
		} else {
			this.context.addWarning(node, `Unknown global variable: ${String(head)}`);
		}
		return [...chain, op.GET_GLOBAL, node.chain.length];
	}

	private namesAVariable(name: string): boolean {
		return this.locals.some((local) => local.name === name) || this.resolveUpvalue(name) !== -1;
	}

	private checkCallArity(node: Extract<Expr, { node: "Call" }>, count: number): void {
		const allowed = this.context.allowedFunctions;
		if (allowed === undefined || !Object.hasOwn(allowed, node.name)) return;
		const [min, max] = allowed[node.name] as [number, number | null];
		if (min <= count && (max === null || count <= max)) return;
		const expected =
			max === null ? `at least ${min}` : min === max ? `exactly ${min}` : `${min} to ${max}`;
		this.context.addError(
			node,
			`Hog function \`${node.name}\` takes ${expected} arguments, got ${count}`,
		);
	}

	/** A caller that declares its functions gets their calls checked here, before `if` and friends are lowered. */
	private checkDeclaredCall(node: Extract<Expr, { node: "Call" }>): void {
		const allowed = this.context.allowedFunctions;
		if (allowed === undefined || this.namesAVariable(node.name)) return;
		if (this.supportedFunctions.has(node.name)) return;
		if (!Object.hasOwn(allowed, node.name)) {
			this.context.addError(node, `Hog function \`${node.name}\` is not implemented`);
			return;
		}
		const count = (node.params ?? node.args).length;
		this.checkCallArity(node, count);
		if (node.name === "multiIf" && count > 3 && count % 2 === 0) {
			this.context.addError(
				node,
				`Hog function \`multiIf\` takes an odd number of arguments, got ${count}. Add a last value to fall back to.`,
			);
		}
	}

	private visitCall(node: Extract<Expr, { node: "Call" }>): Bytecode {
		this.checkDeclaredCall(node);
		const args = node.args;
		if (node.name === "not" && args.length === 1) return [...this.visit(args[0] as Expr), op.NOT];
		if ((node.name === "and" || node.name === "or") && args.length > 1) {
			const response = args.flatMap((arg) => this.visit(arg));
			return [...response, node.name === "and" ? op.AND : op.OR, args.length];
		}
		if (node.name === "if" && args.length >= 2) {
			const expr = this.visit(args[0] as Expr);
			const then = this.visit(args[1] as Expr);
			const otherwise = args.length === 3 ? this.visit(args[2] as Expr) : null;
			const response = [...expr, op.JUMP_IF_FALSE, then.length + (otherwise ? 2 : 0), ...then];
			if (otherwise) response.push(op.JUMP, otherwise.length, ...otherwise);
			return response;
		}
		if (node.name === "multiIf" && args.length >= 2) {
			if (args.length <= 3) return this.visit({ node: "Call", name: "if", args });
			let previous: Bytecode | null =
				args.length % 2 === 0 ? null : this.visit(args.at(-1) as Expr);
			for (let i = args.length - 2 - (args.length % 2); i >= 0; i -= 2) {
				const expr = this.visit(args[i] as Expr);
				const then = this.visit(args[i + 1] as Expr);
				const response = [...expr, op.JUMP_IF_FALSE, then.length + (previous ? 2 : 0), ...then];
				if (previous) response.push(op.JUMP, previous.length, ...previous);
				previous = response;
			}
			return previous as Bytecode;
		}
		if (node.name === "ifNull" && args.length === 2) {
			const expr = this.visit(args[0] as Expr);
			const ifNull = this.visit(args[1] as Expr);
			return [...expr, op.JUMP_IF_STACK_NOT_NULL, ifNull.length + 1, op.POP, ...ifNull];
		}
		// `sql(…)` builds a HogQL syntax tree, a mode this compiler leaves out. A caller that declares
		// its functions has been told already that `sql` is not one; it compiles as an unknown call.
		if (node.name === "sql" && args.length === 1 && this.context.allowedFunctions === undefined) {
			throw new HogCompileError("sql() is not supported here");
		}

		// `f(params)(args)`: the parameters are the first call's arguments.
		const first = node.params ?? args;
		let response: Bytecode = first.flatMap((arg) => this.visit(arg));
		if (this.locals.some((local) => local.name === node.name)) {
			const field = this.visit({ node: "Field", chain: [node.name] });
			response.push(...field, op.CALL_LOCAL, first.length);
		} else {
			const upvalue = this.resolveUpvalue(node.name);
			if (upvalue !== -1) {
				response.push(op.GET_UPVALUE, upvalue, op.CALL_LOCAL, first.length);
			} else {
				const globals = this.context.globals;
				if (
					this.context.allowedFunctions === undefined &&
					globals &&
					Object.hasOwn(globals, node.name)
				) {
					this.context.addNotice(node, `Global variable: ${node.name}`);
				} else if (this.context.allowedFunctions !== undefined) {
					// checked by checkDeclaredCall
				} else if (!this.supportedFunctions.has(node.name) && !isStdlib(node.name)) {
					this.context.addError(node, `Hog function \`${node.name}\` is not implemented`);
				}
				response.push(op.CALL_GLOBAL, node.name, first.length);
			}
		}
		if (node.params !== undefined) {
			const next = args.flatMap((arg) => this.visit(arg));
			response = [...next, ...response, op.CALL_LOCAL, args.length];
		}
		return response;
	}

	private visitExprCall(node: Extract<Expr, { node: "ExprCall" }>): Bytecode {
		// `person.properties.email.startsWith('a')` calls a value, which is never a function.
		if (
			this.context.allowedFunctions !== undefined &&
			node.expr.node === "Field" &&
			!this.namesAVariable(String(node.expr.chain[0]))
		) {
			this.context.addError(
				node,
				`\`${node.expr.chain.join(".")}\` is a value, not a function. Write the function name first, as in lower(properties.name)`,
			);
		}
		const response = node.args.flatMap((arg) => this.visit(arg));
		return [...response, ...this.visit(node.expr), op.CALL_LOCAL, node.args.length];
	}

	private visitTryCatch(node: Extract<Statement, { node: "TryCatchStatement" }>): Bytecode {
		if (node.finally_stmt) throw new HogCompileError("finally blocks are not yet supported");
		if (node.catches.length === 0)
			throw new HogCompileError("try statement must have at least one catch block");
		const tryStmt = this.visit(node.try_stmt);
		const response: Bytecode = [op.TRY, tryStmt.length + 2 + 2, ...tryStmt, op.POP_TRY];

		const endPositions: number[] = [];
		const catches: Bytecode = [];
		this.startScope();
		this.declareLocal("e");
		catches.push(...this.visit({ node: "Field", chain: ["e", "type"] }));
		this.declareLocal("type");
		for (const [variable, type, block] of node.catches) {
			const catchVar = variable || "e";
			const catchType = type || "Error";
			this.startScope();
			if (catchType === "Error") {
				// Catches everything, then jumps to the very end.
				if (catchVar !== "e") {
					this.declareLocal(catchVar);
					catches.push(...this.visit({ node: "Field", chain: ["e"] }));
				}
				catches.push(...this.visit(block));
				catches.push(...this.endScope());
				catches.push(op.JUMP, null);
				endPositions.push(catches.length - 1);
			} else {
				// A named catch: `catch (e: RetryError)`.
				const compare = this.visit({
					node: "CompareOperation",
					op: "==",
					left: { node: "Field", chain: ["type"] },
					right: { node: "Constant", value: catchType },
				});
				catches.push(...compare, op.JUMP_IF_FALSE);
				const body: Bytecode = [];
				if (catchVar !== "e") {
					this.declareLocal(catchVar);
					body.push(...this.visit({ node: "Field", chain: ["e"] }));
				}
				body.push(...this.visit(block));
				const endScope = this.endScope();
				body.push(...endScope);
				catches.push(body.length + 2 - endScope.length, ...body, op.JUMP, null);
				endPositions.push(catches.length - 1);
			}
		}
		// Nothing matched: rethrow.
		catches.push(op.POP, op.THROW);
		const endScope = this.endScope();
		catches.push(...endScope);
		for (const position of endPositions) {
			catches[position] = catches.length - position - endScope.length - 1;
		}
		response.push(op.JUMP, catches.length, ...catches);
		return response;
	}

	private visitFor(node: Extract<Statement, { node: "ForStatement" }>): Bytecode {
		if (node.initializer) this.startScope();
		const initializer = this.visit(node.initializer);
		const condition = this.visit(node.condition);
		const increment = this.visit(node.increment);
		const body = this.visit(node.body);
		const response: Bytecode = [
			...initializer,
			...condition,
			op.JUMP_IF_FALSE,
			body.length + increment.length + 2,
			...body,
			...increment,
			op.JUMP,
			-increment.length - body.length - 2 - condition.length - 2,
		];
		if (node.initializer) response.push(...this.endScope());
		return response;
	}

	private visitForIn(node: Extract<Statement, { node: "ForInStatement" }>): Bytecode {
		const response: Bytecode = [];
		this.startScope();
		const exprLocal = this.declareLocal("__H_expr_H__");
		response.push(...this.visit(node.expr));
		let keysLocal: number | null = null;
		if (node.keyVar !== null) {
			keysLocal = this.declareLocal("__H_keys_H__");
			response.push(op.GET_LOCAL, exprLocal, op.CALL_GLOBAL, "keys", 1);
		}
		const valuesLocal = this.declareLocal("__H_values_H__");
		response.push(op.GET_LOCAL, exprLocal, op.CALL_GLOBAL, "values", 1);
		const indexLocal = this.declareLocal("__H_index_H__");
		response.push(op.INTEGER, 1);
		const limitLocal = this.declareLocal("__H_limit_H__");
		response.push(op.GET_LOCAL, valuesLocal, op.CALL_GLOBAL, "length", 1);
		let keyVarLocal: number | null = null;
		if (node.keyVar !== null) {
			keyVarLocal = this.declareLocal(node.keyVar);
			response.push(op.NULL);
		}
		const valueVarLocal = this.declareLocal(node.valueVar);
		response.push(op.NULL);

		const condition = [op.GET_LOCAL, limitLocal, op.GET_LOCAL, indexLocal, op.LT_EQ];
		const body: Bytecode = [];
		if (node.keyVar !== null) {
			body.push(
				op.GET_LOCAL,
				keysLocal,
				op.GET_LOCAL,
				indexLocal,
				op.GET_PROPERTY,
				op.SET_LOCAL,
				keyVarLocal,
			);
		}
		body.push(
			op.GET_LOCAL,
			valuesLocal,
			op.GET_LOCAL,
			indexLocal,
			op.GET_PROPERTY,
			op.SET_LOCAL,
			valueVarLocal,
		);
		body.push(...this.visit(node.body));
		const increment = [op.GET_LOCAL, indexLocal, op.INTEGER, 1, op.PLUS, op.SET_LOCAL, indexLocal];
		response.push(
			...condition,
			op.JUMP_IF_FALSE,
			body.length + increment.length + 2,
			...body,
			...increment,
			op.JUMP,
			-increment.length - body.length - 2 - condition.length - 2,
		);
		response.push(...this.endScope());
		return response;
	}

	private visitVariableAssignment(left: Expr, right: Expr): Bytecode {
		if (left.node === "TupleAccess") {
			return [
				...this.visit(left.tuple),
				op.INTEGER,
				left.index,
				...this.visit(right),
				op.SET_PROPERTY,
			];
		}
		if (left.node === "ArrayAccess") {
			return [
				...this.visit(left.array),
				...this.visit(left.property),
				...this.visit(right),
				op.SET_PROPERTY,
			];
		}
		if (left.node === "Field" && left.chain.length >= 1) {
			const chain = left.chain;
			const name = String(chain[0]);
			const setProperty = (head: Bytecode): Bytecode => {
				const ops = [...head];
				for (const element of chain.slice(1, -1)) {
					ops.push(typeof element === "number" ? op.INTEGER : op.STRING, element, op.GET_PROPERTY);
				}
				const last = chain.at(-1) as string | number;
				ops.push(
					typeof last === "number" ? op.INTEGER : op.STRING,
					last,
					...this.visit(right),
					op.SET_PROPERTY,
				);
				return ops;
			};
			const index = this.findLocal(name);
			if (index !== -1) {
				if (chain.length === 1) return [...this.visit(right), op.SET_LOCAL, index];
				return setProperty([op.GET_LOCAL, index]);
			}
			const upvalue = this.resolveUpvalue(name);
			if (upvalue !== -1) {
				if (chain.length === 1) return [...this.visit(right), op.SET_UPVALUE, upvalue];
				return setProperty([op.GET_UPVALUE, upvalue]);
			}
			throw new HogCompileError(
				`Variable "${name}" not declared in this scope. Can not assign to globals.`,
			);
		}
		throw new HogCompileError("Can not assign to this type of expression");
	}

	private visitFunction(name: string, params: string[], body: Block): Bytecode {
		const declarations = body.declarations;
		const withReturn: Block =
			declarations.length === 0 || declarations.at(-1)?.node !== "ReturnStatement"
				? { ...body, declarations: [...declarations, { node: "ReturnStatement", expr: null }] }
				: body;
		this.declareLocal(name);
		return this.closure(name, params, withReturn);
	}

	private visitLambda(args: string[], expr: Expr | Statement): Bytecode {
		let body: Node;
		if (expr.node === "Placeholder") {
			body = {
				node: "Block",
				declarations: [
					{ node: "ExprStatement", expr: expr.expr },
					{ node: "ReturnStatement", expr: null },
				],
			};
		} else if (expr.node === "Block") {
			const last = expr.declarations.at(-1);
			body =
				last === undefined || last.node !== "ReturnStatement"
					? {
							...expr,
							declarations: [...expr.declarations, { node: "ReturnStatement", expr: null }],
						}
					: expr;
		} else if (expr.node !== "ReturnStatement") {
			body = STATEMENTS.has(expr.node)
				? {
						node: "Block",
						declarations: [expr as Statement, { node: "ReturnStatement", expr: null }],
					}
				: ({ node: "ReturnStatement", expr: expr as Expr } satisfies ReturnStatement);
		} else {
			body = expr;
		}
		return this.closure("lambda", args, body);
	}

	private closure(name: string, params: string[], body: Node): Bytecode {
		const compiler = new BytecodeCompiler({
			supportedFunctions: this.supportedFunctions,
			args: params,
			context: this.context,
			enclosing: this,
			inRepl: false,
			cohortMembershipSupported: false,
			nullSafeComparisons: false,
		});
		const bytecode = compiler.visit(body);
		const ops: Bytecode = [
			op.CALLABLE,
			name,
			params.length,
			compiler.upvalues.length,
			bytecode.length,
			...bytecode,
			op.CLOSURE,
			compiler.upvalues.length,
		];
		for (const upvalue of compiler.upvalues) ops.push(upvalue.isLocal, upvalue.index);
		return ops;
	}
}

/** Python's `str()` of a constant, for messages. */
function pythonStr(value: Constant["value"]): string {
	if (value === null) return "None";
	if (value === true) return "True";
	if (value === false) return "False";
	return String(value);
}
