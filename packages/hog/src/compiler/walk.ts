/**
 * Walking a Hog syntax tree, as PostHog's `TraversingVisitor`
 * (`posthog/hogql/visitor.py`) does: each node's children in the order its
 * visitor visits them.
 */

import type { Node } from "./ast.ts";

/** A node's children, in visiting order. */
export function children(node: Node): Node[] {
	switch (node.node) {
		case "Constant":
		case "Field":
		case "PositionalRef":
			return [];
		case "ArithmeticOperation":
		case "CompareOperation":
		case "IsDistinctFrom":
			return [node.left, node.right];
		case "And":
		case "Or":
		case "Array":
		case "Tuple":
			return node.exprs;
		case "Not":
		case "Placeholder":
		case "Alias":
		case "TypeCast":
		case "TryCast":
			return [node.expr];
		case "Call":
			return [...(node.params ?? []), ...node.args];
		case "ExprCall":
			return [node.expr, ...node.args];
		case "Lambda":
			return [node.expr];
		case "Dict":
			return node.items.flat();
		case "ArrayAccess":
			return [node.array, node.property];
		case "TupleAccess":
			return [node.tuple];
		case "ArraySlice":
			return [
				node.array,
				...(node.start_expr ? [node.start_expr] : []),
				...(node.end_expr ? [node.end_expr] : []),
			];
		case "NamedArgument":
			return [node.value];
		case "BetweenExpr":
			return [node.expr, node.low, node.high];
		case "Program":
		case "Block":
			return node.declarations;
		case "ExprStatement":
			return node.expr ? [node.expr] : [];
		case "VariableDeclaration":
			return node.expr ? [node.expr] : [];
		case "VariableAssignment":
			return [node.left, node.right];
		case "IfStatement":
			return [node.expr, node.then, ...(node.else_ ? [node.else_] : [])];
		case "WhileStatement":
			return [node.expr, node.body];
		case "ForStatement":
			return [
				...(node.initializer ? [node.initializer] : []),
				...(node.condition ? [node.condition] : []),
				...(node.increment ? [node.increment] : []),
				node.body,
			];
		case "ForInStatement":
			return [node.expr, node.body];
		case "Function":
			return [node.body];
		case "ReturnStatement":
			return node.expr ? [node.expr] : [];
		case "ThrowStatement":
			return [node.expr];
		case "TryCatchStatement":
			return [
				node.try_stmt,
				...node.catches.map(([, , block]) => block),
				...(node.finally_stmt ? [node.finally_stmt] : []),
			];
	}
}

/** Every node of a tree, depth first: `enter` before its children, `exit` after them. */
export function walk(
	node: Node,
	visit: { enter?: (node: Node) => void; exit?: (node: Node) => void },
): void {
	visit.enter?.(node);
	for (const child of children(node)) walk(child, visit);
	visit.exit?.(node);
}
