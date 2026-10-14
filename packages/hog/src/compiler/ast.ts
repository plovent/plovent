/**
 * The Hog AST: PostHog's (`posthog/hogql/ast.py`) for what Hog programs and
 * expressions parse to, in the shape its parsers emit as JSON. `start` and
 * `end` are UTF-16 offsets into the source, past a leading byte-order mark,
 * where the parser sets them; as in PostHog, a NamedArgument has none.
 *
 * One addition: a `Constant` holding a float says so (`float: true`), since a
 * JavaScript number cannot tell `1.0` from `1` and the bytecode can.
 */

export interface Span {
	start?: number;
	end?: number;
}

export type ConstantValue = string | number | boolean | null;

export interface Constant extends Span {
	node: "Constant";
	value: ConstantValue;
	float?: true;
}

export interface Field extends Span {
	node: "Field";
	chain: (string | number)[];
}

export type ArithmeticOp = "+" | "-" | "*" | "/" | "%";

export interface ArithmeticOperation extends Span {
	node: "ArithmeticOperation";
	left: Expr;
	right: Expr;
	op: ArithmeticOp;
}

export type CompareOp =
	| "=="
	| "!="
	| ">"
	| ">="
	| "<"
	| "<="
	| "like"
	| "ilike"
	| "not like"
	| "not ilike"
	| "in"
	| "not in"
	| "in cohort"
	| "not in cohort"
	| "=~"
	| "!~"
	| "=~*"
	| "!~*";

export interface CompareOperation extends Span {
	node: "CompareOperation";
	left: Expr;
	right: Expr;
	op: CompareOp;
	is_null_comparison_style?: true;
}

export interface And extends Span {
	node: "And";
	exprs: Expr[];
}

export interface Or extends Span {
	node: "Or";
	exprs: Expr[];
}

export interface Not extends Span {
	node: "Not";
	expr: Expr;
}

export interface Call extends Span {
	node: "Call";
	name: string;
	args: Expr[];
	/** `f(params)(args)`: the first parenthesised list. */
	params?: Expr[];
	distinct?: true;
}

export interface ExprCall extends Span {
	node: "ExprCall";
	expr: Expr;
	args: Expr[];
}

export interface Lambda extends Span {
	node: "Lambda";
	args: string[];
	expr: Expr | Statement;
}

export interface ArrayNode extends Span {
	node: "Array";
	exprs: Expr[];
}

export interface Tuple extends Span {
	node: "Tuple";
	exprs: Expr[];
}

export interface Dict extends Span {
	node: "Dict";
	items: [Expr, Expr][];
}

export interface ArrayAccess extends Span {
	node: "ArrayAccess";
	array: Expr;
	property: Expr;
	nullish?: true;
}

export interface TupleAccess extends Span {
	node: "TupleAccess";
	tuple: Expr;
	index: number;
	nullish?: true;
}

export interface ArraySlice extends Span {
	node: "ArraySlice";
	array: Expr;
	start_expr?: Expr;
	end_expr?: Expr;
}

export interface Placeholder extends Span {
	node: "Placeholder";
	expr: Expr;
}

export interface NamedArgument extends Span {
	node: "NamedArgument";
	name: string;
	value: Expr;
}

export interface Alias extends Span {
	node: "Alias";
	expr: Expr;
	alias: string;
}

export interface TypeCast extends Span {
	node: "TypeCast" | "TryCast";
	expr: Expr;
	type_name: string;
}

export interface BetweenExpr extends Span {
	node: "BetweenExpr";
	expr: Expr;
	low: Expr;
	high: Expr;
	negated: boolean;
}

export interface IsDistinctFrom extends Span {
	node: "IsDistinctFrom";
	left: Expr;
	right: Expr;
	negated: boolean;
}

export interface PositionalRef extends Span {
	node: "PositionalRef";
	index: number;
}

export type Expr =
	| Constant
	| Field
	| ArithmeticOperation
	| CompareOperation
	| And
	| Or
	| Not
	| Call
	| ExprCall
	| Lambda
	| ArrayNode
	| Tuple
	| Dict
	| ArrayAccess
	| TupleAccess
	| ArraySlice
	| Placeholder
	| NamedArgument
	| Alias
	| TypeCast
	| BetweenExpr
	| IsDistinctFrom
	| PositionalRef;

export interface Program extends Span {
	node: "Program";
	declarations: Statement[];
}

export interface Block extends Span {
	node: "Block";
	declarations: Statement[];
}

export interface ExprStatement extends Span {
	node: "ExprStatement";
	expr: Expr | null;
}

export interface VariableDeclaration extends Span {
	node: "VariableDeclaration";
	name: string;
	expr: Expr | null;
}

export interface VariableAssignment extends Span {
	node: "VariableAssignment";
	left: Expr;
	right: Expr;
}

export interface IfStatement extends Span {
	node: "IfStatement";
	expr: Expr;
	then: Statement;
	else_: Statement | null;
}

export interface WhileStatement extends Span {
	node: "WhileStatement";
	expr: Expr;
	body: Statement;
}

export interface ForStatement extends Span {
	node: "ForStatement";
	initializer: Statement | Expr | null;
	condition: Expr | null;
	increment: Statement | Expr | null;
	body: Statement;
}

export interface ForInStatement extends Span {
	node: "ForInStatement";
	keyVar: string | null;
	valueVar: string;
	expr: Expr;
	body: Statement;
}

export interface FunctionStatement extends Span {
	node: "Function";
	name: string;
	params: string[];
	body: Block;
}

export interface ReturnStatement extends Span {
	node: "ReturnStatement";
	expr: Expr | null;
}

export interface ThrowStatement extends Span {
	node: "ThrowStatement";
	expr: Expr;
}

export interface TryCatchStatement extends Span {
	node: "TryCatchStatement";
	try_stmt: Block;
	/** Each catch as `[variable, type, block]`. */
	catches: [string | null, string | null, Block][];
	finally_stmt: Block | null;
}

export type Statement =
	| Program
	| Block
	| ExprStatement
	| VariableDeclaration
	| VariableAssignment
	| IfStatement
	| WhileStatement
	| ForStatement
	| ForInStatement
	| FunctionStatement
	| ReturnStatement
	| ThrowStatement
	| TryCatchStatement;

export type Node = Expr | Statement;
